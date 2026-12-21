import * as NodeSqlite from "node:sqlite";

import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { initializeV2Database } from "../persistence/initializeV2Database.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
} from "../persistence/Migrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import { bootServiceUnitPath } from "./bootService.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  serviceUnitProgramOf,
  type ServiceUpdateRecord,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// Long enough to copy and migrate a large database, short enough that a hung
// runtime does not hold the pinned-runtime install lock forever.
const STAGED_PREFLIGHT_TIMEOUT = Duration.minutes(5);
// Protocol-3 launchers from before this release roll back a trial that is not prepared
// within 2 minutes; later ones allow 30.
const FIRST_LAUNCHER_WITH_LONG_TRIAL_DEADLINE = "0.0.46-nightly.20261014.3105";
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      /** The launcher protocol the server named; it accepts no other in reply. */
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

/**
 * The install step a staged runtime fails with when it is a release from
 * before the update preflight and so does not know `__service-preflight`.
 */
export const SERVICE_PREFLIGHT_UNSUPPORTED_STEP =
  "running the staged service preflight (the runtime has no such command)";

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

/**
 * Older CLIs parse __service-preflight as cwd and reject its flags at the root command.
 * CLIs without positional arguments reject the subcommand itself.
 */
const isUnknownPreflightCommand = (result: { readonly code: number; readonly stderr: string }) => {
  if (result.code !== 1) return false;
  const stderr = result.stderr.replace(ANSI_ESCAPE, "");
  return (
    /^\s*Unrecognized flag: --database-path(?: in command t3)?\s*$/m.test(stderr) ||
    /^\s*Unknown subcommand "__service-preflight"/m.test(stderr)
  );
};

const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

// The V1 database initializeV2Database imports from when the V2 database at
// the path it is given does not exist yet; it names the same sibling.
const LEGACY_DATABASE_NAME = "state.sqlite";

/**
 * Copies a SQLite database with its online backup through a read-only
 * connection, so it sees one consistent state of a database a running server
 * is still writing and never writes or checkpoints the live files.
 */
export const snapshotDatabase = (sourcePath: string, destinationPath: string) =>
  Effect.tryPromise({
    try: async () => {
      const database = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
      try {
        // Pin one WAL snapshot so commits from the server cannot restart backup progress.
        database.exec("BEGIN");
        database.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
        await NodeSqlite.backup(database, destinationPath);
      } finally {
        database.close();
      }
    },
    catch: (cause) => new PinnedRuntimeInstallError({ step: "snapshotting the database", cause }),
  });

/**
 * Migrate a read-only online backup, including WAL writes, using normal server initialization.
 * Import V1 when V2 is absent; never modify or checkpoint live files.
 */
const migrateDatabaseCopy = Effect.fn("cloud.service_preflight.migrate_database_copy")(function* (
  databasePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyPath = path.join(path.dirname(databasePath), LEGACY_DATABASE_NAME);
  const source = (yield* fs.exists(databasePath))
    ? { path: databasePath, name: path.basename(databasePath) }
    : (yield* fs.exists(legacyPath))
      ? { path: legacyPath, name: LEGACY_DATABASE_NAME }
      : undefined;
  if (source === undefined) return;
  const scratchDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-preflight-" });
  const scratchPath = path.join(scratchDir, path.basename(databasePath));
  yield* snapshotDatabase(source.path, path.join(scratchDir, source.name));
  // Imports the V1 snapshot into the scratch V2 path; a no-op for a V2 snapshot.
  yield* initializeV2Database(scratchPath);
  // Building the layer opens the copy and runs the migrations; the scope
  // closes the connection before the scratch directory is removed.
  yield* Layer.build(SqlitePersistence.layerFromPath(scratchPath));
}, Effect.scoped);

/** What a trial risks under a launcher that may have a fixed deadline. Absent for a local
    `t3 update` and under a launcher that says it waits for migrations. */
export interface ServicePreflightTrial {
  /** Updates the same T3 home from a shell on the host. */
  readonly updateCommand: string;
  /** The runtime a protocol-3 launcher was installed from. */
  readonly launcherVersion?: string | undefined;
  /** The outcome of this launcher's last update, from its context. */
  readonly lastUpdate?: ServiceUpdateRecord | undefined;
  /** Pages in use times page size; undefined when the database cannot be measured. */
  readonly liveBytes?: number | undefined;
  /** How much of the database stays cached during the trial: the Linux prefetch's budget. The
      macOS prefetch reads less up front, but the first scan caches the rest if it fits. */
  readonly cacheBytes: number;
}

// The one measured trial outside memory ran over 36 s per GiB and was killed unfinished, so at
// this size it nears the 30-minute deadline with steps left, and slower disks are common. A wrong
// refusal costs one command on the host; a wrong acceptance, half an hour down and every session.
const LARGE_DATABASE_BYTES = 32 * 1024 ** 3;

/**
 * What a staged runtime answers when asked whether it can take over: the
 * launcher protocol it needs, and whether its migrations run on a copy of the
 * existing database. Callers read exactly one JSON line of this from stdout.
 */
export const runServicePreflight = Effect.fn("cloud.service_preflight.run")(function* (input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly trial?: ServicePreflightTrial | undefined;
  readonly version?: string;
}) {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    const blocked: ServicePreflightResult = {
      status: "blocked",
      version,
      // A stale `t3` earlier on PATH (an old npm/nvm global) makes `t3 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but t3@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\`.`,
        `Check that \`t3 --version\` prints ${version} and that \`which -a t3\` lists no older t3 (such as an npm or nvm install) first, then run \`~/.local/bin/t3 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `t3 service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
    return blocked;
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm t3@${version} supports it.`,
    };
  }
  if ("message" in recorded) return { status: "blocked", version, reason: recorded.message };
  const { reason, latest = 0 } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason };

  const { trial } = input;
  if (trial !== undefined && latest < BUILD_MIGRATION_HEAD) {
    const { launcherVersion, lastUpdate, liveBytes } = trial;
    const runLocally = [
      "Nothing was stopped or changed.",
      `On the server machine, in a terminal outside T3 Code, stop the service, copy ${input.databasePath} and any -wal and -shm files beside it (this way makes no backup), then run \`${trial.updateCommand}\`.`,
      "It has no time limit, and the server is down until the upgrade ends.",
      "It also starts a current launcher, which waits while the database upgrades, so later updates can run from the app.",
    ];
    if (
      launcherProtocol === 3 &&
      launcherVersion !== undefined &&
      isExactServiceVersion(launcherVersion) &&
      compareExactServiceVersions(launcherVersion, FIRST_LAUNCHER_WITH_LONG_TRIAL_DEADLINE) < 0
    ) {
      return {
        status: "blocked",
        version,
        reason: [
          `The background service still runs the service launcher from t3@${launcherVersion}, which rolls an update back if it is not ready within 2 minutes.`,
          `t3@${version} has database migrations to run, and they can take longer than that.`,
          ...runLocally,
        ].join(" "),
      };
    }
    if (lastUpdate?.status === "rolled-back" && lastUpdate.reason === "prepared-timeout") {
      return {
        status: "blocked",
        version,
        reason: [
          "The last update from the app was rolled back because the server was not ready in time.",
          `The background service's launcher does not confirm that it waits for a long database upgrade, so t3@${version} could be rolled back the same way.`,
          ...runLocally,
        ].join(" "),
      };
    }
    if (
      latest < LATEST_DEADLINE_BREAKING_MIGRATION_ID &&
      liveBytes !== undefined &&
      liveBytes > LARGE_DATABASE_BYTES &&
      liveBytes > trial.cacheBytes
    ) {
      return {
        status: "blocked",
        version,
        reason: [
          `Upgrading this ${Math.round(liveBytes / 1024 ** 3)} GiB database to t3@${version} is likely to take more than 30 minutes.`,
          "The background service's launcher does not confirm that it waits that long, so the update could be rolled back.",
          ...runLocally,
        ].join(" "),
      };
    }
  }

  return yield* migrateDatabaseCopy(input.databasePath).pipe(
    Effect.as<ServicePreflightResult>({
      status: "ready",
      version,
      launcherProtocol,
    }),
    Effect.catchCause((cause) =>
      Effect.succeed<ServicePreflightResult>({
        status: "blocked",
        version,
        reason: `t3@${version} cannot run on this server's data: migration of a copy of the existing database failed: ${failureMessage(cause)}`,
      }),
    ),
  );
});

/** The version of the launcher runtime the installed service definition starts. A remote update
    never replaces it. */
export const installedLauncherVersion = Effect.fn(
  "cloud.service_preflight.installed_launcher_version",
)(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unitPath = yield* bootServiceUnitPath();
  if (unitPath === undefined) return undefined;
  const program = yield* fs.readFile(unitPath).pipe(
    Effect.map((bytes) => serviceUnitProgramOf(decodeServiceUnit(bytes))),
    Effect.orElseSucceed(() => undefined),
  );
  return program === undefined ? undefined : path.basename(path.dirname(program));
});

function decodeServicePreflightResult(
  value: unknown,
  launcherProtocol: SupportedLauncherProtocol,
): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.launcherProtocol === launcherProtocol &&
    typeof record.version === "string"
  ) {
    return { status: "ready", version: record.version, launcherProtocol };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
  }) {
    // Local installs bring their own launcher. Older builds may predate protocol 4,
    // but every stable release since 0.0.43 accepts 3.
    const launcherProtocol =
      input.launcherProtocol ??
      (compareExactServiceVersions(input.targetVersion, packageJson.version) < 0
        ? 3
        : SERVICE_LAUNCHER_PROTOCOL);
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        // A shell inside the service inherits its launcher's context, but a local install is no
        // trial under that launcher.
        ...(input.launcherProtocol === undefined
          ? { env: { [SERVICE_LAUNCHER_CONTEXT_ENV]: "" } }
          : {}),
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
        timeout: STAGED_PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step: isUnknownPreflightCommand({ code: Number(result.code), stderr: result.stderr })
          ? SERVICE_PREFLIGHT_UNSUPPORTED_STEP
          : step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
    if (preflight === undefined || preflight.version !== input.targetVersion) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
