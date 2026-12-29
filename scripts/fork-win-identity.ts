#!/usr/bin/env node

// Validate the built Windows arm64 unpacked app and NSIS update artifacts
// against Skald Code's identity, architecture, version, and fork update feed.
// See docs/operations/fork-server.md.

import { extractFile } from "@electron/asar";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { DESKTOP_APP_ID, DESKTOP_PRODUCT_NAME } from "./lib/desktop-app-id.ts";

export const PE_MACHINE_ARM64 = 0xaa64;
export const PE_MACHINE_X64 = 0x8664;

/** Reads the COFF Machine field from a Windows PE binary, or undefined if not a valid PE image. */
export const readPeMachine = (bytes: Uint8Array): number | undefined => {
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peOffset = view.getUint32(0x3c, true);
  if (peOffset + 6 > bytes.length) return undefined;
  if (
    bytes[peOffset] !== 0x50 ||
    bytes[peOffset + 1] !== 0x45 ||
    bytes[peOffset + 2] !== 0x00 ||
    bytes[peOffset + 3] !== 0x00
  ) {
    return undefined;
  }
  return view.getUint16(peOffset + 4, true);
};

export class WinIdentityError extends Schema.TaggedError<WinIdentityError>()("WinIdentityError", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `The Windows app is not the release's arm64 build: ${this.problems.join(" ")}`;
  }
}

const AppPackageJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
  }),
);
const decodeAppPackageJson = Schema.decodeEffect(AppPackageJson);

const AppUpdate = fromYaml(
  Schema.Struct({
    provider: Schema.Literal("github"),
    owner: Schema.Literal("atlitech"),
    repo: Schema.Literal("skald-code"),
    channel: Schema.Literal("atli"),
  }),
);
const UpdateManifest = fromYaml(
  Schema.Struct({
    version: Schema.String,
    files: Schema.Array(
      Schema.Struct({ url: Schema.String, sha512: Schema.String, size: Schema.Number }),
    ),
  }),
);

const decodeAppUpdate = Schema.decodeEffect(AppUpdate);
const decodeUpdateManifest = Schema.decodeEffect(UpdateManifest);

const checkArm64Pe = Effect.fn("checkArm64Pe")(function* (filePath: string, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath);
  if (!exists) return `${label} is missing at ${filePath}.`;
  const bytes = yield* fs.readFile(filePath);
  const machine = readPeMachine(bytes);
  if (machine !== PE_MACHINE_ARM64) {
    return `${label} has PE machine ${machine === undefined ? "none" : `0x${machine.toString(16)}`}, not arm64 (0x${PE_MACHINE_ARM64.toString(16)}).`;
  }
  return undefined;
});

export const checkWinIdentity = Effect.fn("checkWinIdentity")(function* (input: {
  readonly unpackedDir: string;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appExeName = `${DESKTOP_PRODUCT_NAME}.exe`;
  const appExePath = path.join(input.unpackedDir, appExeName);
  const monitorPath = path.join(
    input.unpackedDir,
    "resources",
    "resource-monitor",
    "t3-resource-monitor.exe",
  );
  const asarPath = path.join(input.unpackedDir, "resources", "app.asar");

  const problems: Array<string> = [];
  const exeProblem = yield* checkArm64Pe(appExePath, appExeName);
  if (exeProblem) problems.push(exeProblem);
  const monitorProblem = yield* checkArm64Pe(monitorPath, "t3-resource-monitor.exe");
  if (monitorProblem) problems.push(monitorProblem);

  if (!(yield* fs.exists(asarPath))) {
    problems.push(`resources/app.asar is missing under ${input.unpackedDir}.`);
  } else {
    const pkgOption = yield* Effect.try({
      try: () => extractFile(asarPath, "package.json").toString("utf8"),
      catch: () =>
        new WinIdentityError({
          problems: ["resources/app.asar package.json could not be read."],
        }),
    }).pipe(Effect.flatMap(decodeAppPackageJson), Effect.option);
    if (Option.isNone(pkgOption)) {
      problems.push("resources/app.asar package.json could not be decoded.");
    } else if (pkgOption.value.version !== input.version) {
      problems.push(
        `app.asar package.json version is '${pkgOption.value.version}', not '${input.version}'.`,
      );
    }
  }

  if (problems.length > 0) {
    return yield* new WinIdentityError({ problems });
  }
  return {
    appId: DESKTOP_APP_ID,
    executable: appExeName,
    arch: "arm64",
    version: input.version,
  } as const;
});

export const checkWinUpdateArtifacts = Effect.fn("checkWinUpdateArtifacts")(function* (input: {
  readonly appUpdateYml: string;
  readonly releaseDir: string;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  yield* decodeAppUpdate(input.appUpdateYml);
  const manifest = yield* decodeUpdateManifest(
    yield* fs.readFileString(path.join(input.releaseDir, "atli.yml")),
  );
  const installer = `T3-Code-${input.version}-arm64.exe`;
  if (
    manifest.version !== input.version ||
    !manifest.files.some((file) => file.url === installer)
  ) {
    return yield* new WinIdentityError({
      problems: ["The Windows OTA manifest must name this release and its arm64 NSIS installer."],
    });
  }
  for (const file of manifest.files) {
    if (file.url !== installer) {
      return yield* new WinIdentityError({
        problems: [`Unexpected Windows OTA payload: ${file.url}.`],
      });
    }
    const bytes = yield* fs.readFile(path.join(input.releaseDir, file.url));
    const sha512 = Base64.encode(yield* digest.digest(Digest.sha512, bytes));
    if (bytes.length !== file.size || sha512 !== file.sha512) {
      return yield* new WinIdentityError({
        problems: [`Windows OTA checksum or size mismatch for ${file.url}.`],
      });
    }
  }
  const blockmap = yield* fs.stat(path.join(input.releaseDir, `${installer}.blockmap`));
  if (blockmap.size === 0n) {
    return yield* new WinIdentityError({ problems: ["The Windows installer blockmap is empty."] });
  }
});

const command = Command.make(
  "fork-win-identity",
  {
    unpackedDir: Flag.String("unpacked-dir").pipe(
      Flag.withDescription("Path to electron-builder's win-arm64-unpacked directory."),
    ),
    releaseDir: Flag.String("release-dir").pipe(
      Flag.withDescription("Directory holding the built NSIS installer, blockmap, and atli.yml."),
    ),
    // `--version` is the runner's own flag.
    version: Flag.String("release-version").pipe(
      Flag.withDescription("Fork version, for example 0.0.46-atli.1."),
    ),
  },
  (options) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const identity = yield* checkWinIdentity({
        unpackedDir: options.unpackedDir,
        version: options.version,
      });
      const appUpdateYml = yield* fs.readFileString(
        path.join(options.unpackedDir, "resources", "app-update.yml"),
      );
      yield* checkWinUpdateArtifacts({
        appUpdateYml,
        releaseDir: options.releaseDir,
        version: options.version,
      });
      yield* Effect.log(
        `${identity.appId} ${identity.version} (${identity.executable}, ${identity.arch}): the release's Windows app.`,
      );
    }),
).pipe(
  Command.withDescription(
    "Check the fork Windows arm64 app's executable, version, and update feed.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    NodeRuntime.runMain,
  );
}
