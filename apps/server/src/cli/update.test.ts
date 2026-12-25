import packageJson from "../../package.json" with { type: "json" };
// oxlint-disable effecttsgo/node-builtin-import -- tests seed a real SQLite database and read it back.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";
import { vi } from "vite-plus/test";
import * as BootService from "../cloud/bootService.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  repointLauncher,
  resolveMirrorVersion,
  resolveNewestVersion,
  runUpdate,
} from "./update.ts";

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const emptyBootServiceLayer = (input: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-service-home-" });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (command) =>
          command.command === "busctl"
            ? Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected boot service command: ${command.command}`),
      });
      return BootService.layer({
        baseDir: input.baseDir,
        logsDir: input.logsDir,
        cliVersion: "0.0.0",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected boot service http request")),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

const unusedProcessRunnerLayer = Layer.succeed(
  ProcessRunner.ProcessRunner,
  ProcessRunner.ProcessRunner.of({
    run: () => Effect.die("unexpected process run"),
  }),
);

const nextVersion = (increment = 1) => {
  const [major, minor, patch] = packageJson.version.split(".");
  return `${major}.${minor}.${Number.parseInt(patch ?? "0", 10) + increment}`;
};

it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/pingdotgg/t3code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(`${page}/${url.searchParams.get("per_page")}`);
      const tag_name = page === "1" ? "v1.2.4-preview.20260101.1" : "v1.2.3";
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([{ tag_name }])));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3");
    assert.deepStrictEqual(pages, ["1/20", "1/100", "2/100"]);
  }),
);

it.effect("discovers the next fork release without offering upstream stable or nightly", () =>
  Effect.gen(function* () {
    const httpClient = HttpClient.make((request) => {
      assert.equal(
        request.url,
        "https://api.github.com/repos/atlitech/skald-code/releases?per_page=20&page=1",
      );
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json([
            { tag_name: "v1.2.4" },
            { tag_name: "v1.2.4-nightly.20261106.1" },
            { tag_name: "v1.2.4-atli.10" },
          ]),
        ),
      );
    });
    const version = yield* resolveNewestVersion(
      "stable",
      undefined,
      undefined,
      "1.2.4-atli.9",
    ).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.4-atli.10");
  }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/t3code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.equal(
      yield* resolve("stable", "win32", "x64", "'version': '1.4.0'\nfiles: []\n"),
      "1.4.0",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/t3code/latest-mac.yml?token=abc",
      "https://updates.example.com/t3code/nightly-linux-arm64.yml?token=abc",
      "https://updates.example.com/t3code/latest.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.layer(NodeServices.layer)("t3 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly channel?: "stable" | "nightly"; readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      allowUnadmitted: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
          unusedProcessRunnerLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages T3 Code updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "nightly" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "stable", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages T3 Code updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/t3code" },
        { channel: "stable" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update launcher", (it) => {
  it.effect.each([
    { via: "the physical T3 home", symlinked: false },
    { via: "a symlink to the T3 home", symlinked: true },
    { via: "an alias to the launcher", symlinked: false, throughAlias: true },
  ])("updates the version a legacy symlink runs using $via", ({ symlinked, throughAlias }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }));
      const home = path.join(root, "home");
      const alias = path.join(root, "home-link");
      const baseDir = symlinked ? alias : home;
      const oldExe = path.join(home, "runtime/versions/1.0.0/t3");
      const newExe = path.join(baseDir, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(home);
      if (symlinked) yield* fs.symlink(home, alias);
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const command = throughAlias ? path.join(root, "t3") : launcher;
      if (throughAlias) yield* fs.symlink("bin/t3", command);
      const script = path.join(root, "bin/t3-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: command,
        baseDir,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      if (throughAlias) assert.equal(yield* fs.readLink(command), "bin/t3");
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "t3.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", "t3.cmd");
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", "t3.cmd");
      const wrapped = `@echo off\r\nset T3_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "t3.exe");
        const targetEntryPath = path.join(linkedHome, "runtime", "versions", "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "t3.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "t3.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "t3");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/t3");
        const alias = path.join(root, "alias/t3");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/t3");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/t3");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/t3\n" },
    { name: "Windows launcher records", recorded: "C:\\t3.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after t3 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "t3"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the T3 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "t3");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/t3"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/t3"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches t3.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/t3"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const copy = path.join(root, "copy/t3");
      const foreign = path.join(root, "foreign/t3");
      const elsewhere = path.join(root, "elsewhere/t3");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/t3");
      const otherLauncher = path.join(root, "other/bin/t3");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/t3"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

// Without terminals, update skips its restart prompt whatever runs the test.
const withoutTerminals = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: false });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

it.layer(NodeServices.layer)("t3 update with a background service", (it) => {
  it.effect("names the version a service with a pending restart still runs", () =>
    Effect.gen(function* () {
      yield* withoutTerminals;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3 update " });
      const version = packageJson.version;
      const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
      const unitPath = path.join(baseDir, "t3code.service");
      const logPath = path.join(baseDir, "boot-service.log");
      // An earlier `t3 update` pointed the service at this version without restarting it.
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: true,
          current: false,
          installedVersion: version,
          installedBaseDir: baseDir,
          problems: ["restart-pending"],
          unitPath,
          logPath,
        }),
        install: () => Effect.succeed({ program: [runtime.entryPath], baseDir, unitPath, logPath }),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(service);
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          input.args?.includes("--version") === true
            ? Effect.succeed(processOutput(`t3 v${version}\n`))
            : input.args?.includes("__service-preflight") === true
              ? Effect.succeed(
                  processOutput(
                    JSON.stringify({
                      status: "ready",
                      version,
                      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                    }),
                  ),
                )
              : unrelatedLsof.run(input),
      });

      const output = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        allowUnadmitted: false,
        channel: undefined,
        requestedVersion: version,
        allowDowngrade: false,
        assumeYes: false,
      }).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.include(
        output,
        `Background service still running the version before ${version}. Run \`t3 service restart\` when you are ready to switch it to ${version}.`,
      );
      // The home holds a space, so the printed command is quoted to paste into a shell.
      assert.include(output, `  Run '${runtime.entryPath}'`);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});

const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveSha256 = Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes)).pipe(
  Effect.map((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  ),
);
const processOutput = (stdout: string, code = 0, stderr = "") => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

// What a t3 CLI that has no `__service-preflight` prints, exit code 1: its
// root command reads the unknown name as its optional `cwd` argument and
// rejects the preflight flags (as captured from this repository's CLI).
const unknownPreflightStderr =
  "\n\u001b[1m\u001b[31mERROR\u001b[0m\n  Unrecognized flag: --database-path in command t3\u001b[0m\n  Unrecognized flag: --launcher-protocol in command t3\u001b[0m\n";
// The same CLI if its root took no argument: the framework names the command.
const unknownSubcommandStderr = '\nERROR\n  Unknown subcommand "__service-preflight" for "t3"\n';
const preflightFailures = {
  unknown: unknownPreflightStderr,
  "unknown-subcommand": unknownSubcommandStderr,
  // A release that knows the command but crashes running it.
  failed: "\nERROR\n  Error: SQLITE_CORRUPT: database disk image is malformed\n",
} as const;

/**
 * Runs `t3 update <version>` against a fake release (ADMISSION.json served
 * only when `admission` is given) and a fake staged runtime that answers
 * `--version` and the update preflight. No background service is installed
 * unless `service` names the version one serving this home runs.
 */
const runFakeUpdate = Effect.fn("test.run_fake_update")(function* (options: {
  readonly version: string;
  readonly admission?: { readonly archiveSha256: string } | undefined;
  /**
   * "unknown" and "unknown-subcommand" are releases from before the update
   * preflight existed; "failed" is one whose preflight exits non-zero.
   */
  readonly preflight?: "ready" | "blocked" | keyof typeof preflightFailures;
  /**
   * Seeds a complete runtime for the version before updating, recording this
   * archive digest, or none when null.
   */
  readonly cachedDigest?: string | null;
  readonly allowUnadmitted?: boolean;
  readonly allowDowngrade?: boolean;
  /** An existing T3 home to update; a fresh one without a database by default. */
  readonly baseDir?: string;
  /** A background service serving this home on this version. */
  readonly service?: {
    readonly version: string;
    readonly problems?: BootService.BootServiceStatus["problems"];
  };
  /** Contents served for these paths instead of the disk, such as a `/proc` file. */
  readonly files?: Readonly<Record<string, string>>;
  /** Runs `t3` as an executable started through this launcher symlink. */
  readonly launcherPath?: string;
  /** Called before every rename the update makes, so a test can observe or fail one. */
  readonly onRename?: (
    from: string,
    to: string,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir =
    options.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-run-" }));
  const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
  const versionDir = path.join(baseDir, "runtime", "versions", options.version);
  if (options.cachedDigest !== undefined) {
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(path.join(versionDir, "t3"), "cached\n");
    yield* fs.writeFileString(path.join(versionDir, ".install-complete"), `${options.version}\n`);
    if (options.cachedDigest !== null) {
      yield* fs.writeFileString(
        path.join(versionDir, ".archive-sha256"),
        `${options.cachedDigest}\n`,
      );
    }
  }
  const requests: string[] = [];
  const commands: string[][] = [];
  const warnings: unknown[] = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push([input.command, ...input.args]);
        if (input.command === "tar") {
          const stagingDir = input.args[input.args.indexOf("-C") + 1];
          if (stagingDir === undefined) return yield* Effect.die("missing tar target");
          yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n").pipe(Effect.orDie);
          return processOutput("");
        }
        if (input.args.includes("--version")) return processOutput(`t3 v${options.version}\n`);
        if (
          options.preflight !== undefined &&
          options.preflight !== "ready" &&
          options.preflight !== "blocked"
        ) {
          return processOutput("", 1, preflightFailures[options.preflight]);
        }
        return processOutput(
          JSON.stringify(
            options.preflight === "blocked"
              ? { status: "blocked", version: options.version, reason: "migration failed" }
              : {
                  status: "ready",
                  version: options.version,
                  launcherProtocol: Number(
                    input.args[input.args.indexOf("--launcher-protocol") + 1],
                  ),
                },
          ),
        );
      }),
  });
  const sha256 = yield* archiveSha256;
  const httpClient = HttpClient.make((request) => {
    requests.push(request.url);
    if (request.url.endsWith("/SHA256SUMS")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(`${sha256}  t3-${options.version}-linux-x64.tar.gz\n`),
        ),
      );
    }
    if (request.url.endsWith("/ADMISSION.json")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          options.admission === undefined
            ? new Response("Not Found", { status: 404 })
            : new Response(
                JSON.stringify({
                  version: options.version,
                  archive: `t3-${options.version}-linux-x64.tar.gz`,
                  archiveSha256: options.admission.archiveSha256,
                }),
              ),
        ),
      );
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(archiveBytes)));
  });
  // The service switch builds its own BootService for the target version.
  const serviceCalls: string[] = [];
  const bootService = BootService.BootService.of({
    install: (installOptions) =>
      Effect.sync(() => {
        serviceCalls.push(`install start=${installOptions?.start}`);
        return { program: [], baseDir, logPath: "", unitPath: "" };
      }),
    restart: Effect.die("unexpected service restart"),
    stop: Effect.die("unexpected service stop"),
    withStopped: () => Effect.die("unexpected service withStopped"),
    uninstall: Effect.die("unexpected service uninstall"),
    status: Effect.succeed(
      options.service === undefined
        ? { supported: false, installed: false, current: false, unitPath: "", logPath: "" }
        : {
            supported: true,
            installed: true,
            current: false,
            installedVersion: options.service.version,
            installedBaseDir: baseDir,
            problems: options.service.problems ?? [],
            unitPath: "",
            logPath: "",
          },
    ),
  });
  vi.spyOn(BootService, "layer").mockReturnValue(
    Layer.succeed(BootService.BootService, bootService),
  );
  const onRename = options.onRename;
  const files = options.files ?? {};
  const updateFs: FileSystem.FileSystem = {
    ...fs,
    readFileString: (filePath, encoding) =>
      files[filePath] === undefined
        ? fs.readFileString(filePath, encoding)
        : Effect.succeed(files[filePath]),
    rename: (from, to) =>
      onRename === undefined
        ? fs.rename(from, to)
        : onRename(from, to).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.andThen(fs.rename(from, to)),
          ),
  };
  const exit = yield* runUpdate({
    baseDir,
    logsDir: path.join(baseDir, "logs"),
    serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
    databasePath: dbPath,
    channel: undefined,
    requestedVersion: options.version,
    allowDowngrade: options.allowDowngrade ?? false,
    allowUnadmitted: options.allowUnadmitted ?? false,
    assumeYes: true,
  }).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.provideService(BootService.BootService, bootService),
    Effect.provideService(FileSystem.FileSystem, updateFs),
    Effect.provideService(HostProcess.IsExecutable, options.launcherPath !== undefined),
    Effect.provideService(HostProcess.InvokedAs, options.launcherPath ?? "t3"),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.Environment, {
      T3CODE_RELEASE_BASE_URL: "https://releases.example/download",
    }),
    Effect.provide(
      Layer.merge(
        ManagedPolicy.layerTest(),
        Logger.layer(
          [Logger.make((entry) => (entry.logLevel === "Warn" ? warnings.push(entry.message) : 0))],
          { mergeWithExisting: false },
        ),
      ),
    ),
    Effect.exit,
  );
  const versionsDir = path.join(baseDir, "runtime", "versions");
  const published = (yield* fs.exists(versionsDir))
    ? (yield* fs.readDirectory(versionsDir)).filter((entry) => !entry.startsWith("."))
    : [];
  const recordedDigest = yield* fs
    .readFileString(path.join(versionDir, ".archive-sha256"))
    .pipe(Effect.option);
  const entry = yield* fs.readFileString(path.join(versionDir, "t3")).pipe(Effect.option);
  return {
    exit,
    requests,
    commands,
    warnings,
    published,
    baseDir,
    dbPath,
    recordedDigest,
    entry,
    serviceCalls,
  };
});

const failureReason = (exit: Exit.Exit<unknown, unknown>) =>
  exit._tag === "Failure" ? String(exit.cause) : "";

it.layer(NodeServices.layer)("t3 update admission and preflight", (it) => {
  it.effect("installs an official version without asking for an admission record", () =>
    Effect.gen(function* () {
      const run = yield* runFakeUpdate({ version: nextVersion(1) });
      assert.equal(run.exit._tag, "Success");
      assert.isFalse(run.requests.some((url) => url.endsWith("/ADMISSION.json")));
      assert.deepEqual(run.published, [nextVersion(1)]);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("installs an admitted fork version after migrating a copy of the database", () =>
    Effect.gen(function* () {
      const run = yield* runFakeUpdate({
        version: `${nextVersion(1)}-atli.1`,
        admission: { archiveSha256: yield* archiveSha256 },
      });
      assert.equal(run.exit._tag, "Success");
      assert.deepEqual(run.published, [`${nextVersion(1)}-atli.1`]);
      assert.isTrue(
        run.commands.some(
          (command) =>
            command.includes("__service-preflight") &&
            command[command.indexOf("--database-path") + 1] === run.dbPath,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect.each([
    ["no admission record", undefined, "has no admission record"],
    [
      "a record for another digest",
      "0".repeat(64),
      "is not the archive its admission record admitted",
    ],
  ] as const)(
    "refuses an unadmitted fork version with %s and changes nothing",
    ([, digest, reason]) =>
      Effect.gen(function* () {
        const run = yield* runFakeUpdate({
          version: `${nextVersion(1)}-atli.1`,
          admission: digest === undefined ? undefined : { archiveSha256: digest },
          // Not a pre-admission version, so the owner override does not apply.
          allowUnadmitted: true,
        });
        assert.equal(run.exit._tag, "Failure");
        assert.include(failureReason(run.exit), reason);
        assert.include(failureReason(run.exit), "--allow-unadmitted applies only to");
        assert.deepEqual(run.commands, []);
        assert.deepEqual(run.published, []);
      }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("refuses a pre-admission version without the owner override", () =>
    Effect.gen(function* () {
      const run = yield* runFakeUpdate({ version: "0.0.46-atli.2", allowDowngrade: true });
      assert.include(failureReason(run.exit), "Pass --allow-unadmitted");
      assert.deepEqual(run.published, []);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("installs a pre-admission version on the owner override and logs it", () =>
    Effect.gen(function* () {
      const run = yield* runFakeUpdate({
        version: "0.0.46-atli.2",
        allowDowngrade: true,
        allowUnadmitted: true,
      });
      assert.equal(run.exit._tag, "Success");
      assert.deepEqual(run.published, ["0.0.46-atli.2"]);
      assert.isTrue(
        run.warnings.some((message) => String(message).includes("unadmitted pre-admission")),
      );
      assert.isTrue(
        (yield* TestConsole.logLines).some((line) =>
          String(line).includes("t3@0.0.46-atli.2 without admission (--allow-unadmitted)"),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("refuses a version whose preflight cannot migrate the database", () =>
    Effect.gen(function* () {
      const run = yield* runFakeUpdate({ version: nextVersion(1), preflight: "blocked" });
      assert.include(
        failureReason(run.exit),
        `Not switching to t3@${nextVersion(1)}: migration failed`,
      );
      assert.deepEqual(run.published, []);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect.each(["unknown", "unknown-subcommand"] as const)(
    "tolerates a rollback target that does not know the preflight (%s), and logs it",
    (preflight) =>
      Effect.gen(function* () {
        const rollback = yield* runFakeUpdate({
          version: "0.0.44",
          preflight,
          allowDowngrade: true,
        });
        assert.equal(rollback.exit._tag, "Success");
        assert.deepEqual(rollback.published, ["0.0.44"]);
        assert.isTrue(
          rollback.warnings.some((message) => String(message).includes("no update preflight")),
        );
      }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("refuses a rollback whose preflight fails for any other reason", () =>
    Effect.gen(function* () {
      for (const preflight of ["failed", "blocked"] as const) {
        const rollback = yield* runFakeUpdate({
          version: "0.0.44",
          preflight,
          allowDowngrade: true,
        });
        assert.equal(rollback.exit._tag, "Failure", preflight);
        assert.deepEqual(rollback.published, [], preflight);
        assert.deepEqual(rollback.warnings, [], preflight);
      }
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect.each(["unknown", "unknown-subcommand", "failed"] as const)(
    "refuses an upgrade whose preflight does not answer (%s)",
    (preflight) =>
      Effect.gen(function* () {
        const upgrade = yield* runFakeUpdate({ version: nextVersion(1), preflight });
        assert.equal(upgrade.exit._tag, "Failure");
        assert.deepEqual(upgrade.published, []);
        assert.deepEqual(upgrade.warnings, []);
      }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("switches to a cached fork runtime that records the admitted digest", () =>
    Effect.gen(function* () {
      const digest = yield* archiveSha256;
      const run = yield* runFakeUpdate({
        version: `${nextVersion(1)}-atli.1`,
        admission: { archiveSha256: digest },
        cachedDigest: digest,
      });
      assert.equal(run.exit._tag, "Success");
      assert.isFalse(run.requests.some((url) => url.endsWith(".tar.gz")));
      assert.isFalse(run.commands.some(([command]) => command === "tar"));
      assert.deepEqual(Option.getOrUndefined(run.entry), "cached\n");
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect.each([
    ["no digest", null],
    ["another digest", "0".repeat(64)],
  ] as const)(
    "reinstalls a cached fork runtime that records %s from the admitted archive",
    ([, cachedDigest]) =>
      Effect.gen(function* () {
        const digest = yield* archiveSha256;
        const run = yield* runFakeUpdate({
          version: `${nextVersion(1)}-atli.1`,
          admission: { archiveSha256: digest },
          cachedDigest,
        });
        assert.equal(run.exit._tag, "Success");
        assert.isTrue(run.requests.some((url) => url.endsWith("/SHA256SUMS")));
        assert.isTrue(run.requests.some((url) => url.endsWith(".tar.gz")));
        assert.deepEqual(Option.getOrUndefined(run.entry), "#!/bin/sh\n");
        assert.deepEqual(Option.getOrUndefined(run.recordedDigest), `${digest}\n`);
      }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );
});

const fileSha256 = (filePath: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
const SERVICE_VERSION = "0.0.46";
const DISPLACED_FILE = "recovery/displaced/19700101T000000000Z-earlier/statev2.sqlite";

/**
 * A T3 home with a database (or bytes that are not one), the runtime it runs
 * now behind a launcher symlink, and a database an earlier recover set aside.
 */
const makeHomeWithDatabase = Effect.fn("test.make_update_home_with_database")(function* (options: {
  readonly fromVersion: string;
  readonly fromArchiveSha256?: string | undefined;
  readonly database?: "sqlite" | "garbage";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-home-" });
  const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
  if (options.database === "garbage") {
    yield* fs.writeFileString(dbPath, "this is not a SQLite database\n".repeat(64));
  } else {
    const database = new NodeSqlite.DatabaseSync(dbPath);
    database.exec("create table notes (value text); insert into notes values ('kept');");
    database.close();
  }
  const fromRuntime = path.join(baseDir, "runtime", "versions", options.fromVersion);
  yield* fs.makeDirectory(fromRuntime, { recursive: true });
  yield* fs.writeFileString(path.join(fromRuntime, "t3"), "#!/bin/sh\n");
  if (options.fromArchiveSha256 !== undefined) {
    yield* fs.writeFileString(
      path.join(fromRuntime, ".archive-sha256"),
      `${options.fromArchiveSha256}\n`,
    );
  }
  const launcherPath = path.join(baseDir, "bin", "t3");
  yield* fs.makeDirectory(path.dirname(launcherPath), { recursive: true });
  yield* fs.symlink(path.join(fromRuntime, "t3"), launcherPath);
  const displacedPath = path.join(baseDir, DISPLACED_FILE);
  yield* fs.makeDirectory(path.dirname(displacedPath), { recursive: true });
  yield* fs.writeFileString(displacedPath, "an earlier database\n");
  return { baseDir, dbPath, fromRuntime, launcherPath, displacedPath };
});

const pointsDirOf = (path: Path.Path, baseDir: string) => path.join(baseDir, "recovery", "points");

it.layer(NodeServices.layer)("t3 update backup retention", (it) => {
  it.effect.each([true, false])("updates without retained snapshots (service: %s)", (withService) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeHomeWithDatabase({
        fromVersion: withService ? SERVICE_VERSION : packageJson.version,
      });
      const before = fileSha256(home.dbPath);
      const run = yield* runFakeUpdate({
        version: nextVersion(),
        baseDir: home.baseDir,
        launcherPath: home.launcherPath,
        ...(withService ? { service: { version: SERVICE_VERSION } } : {}),
      });
      assert.equal(run.exit._tag, "Success", failureReason(run.exit));
      assert.isFalse(yield* fs.exists(pointsDirOf(path, home.baseDir)));
      assert.equal(fileSha256(home.dbPath), before);
      assert.equal(yield* fs.readFileString(home.displacedPath), "an earlier database\n");
      assert.deepEqual(run.serviceCalls, withService ? ["install start=true"] : []);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "does not touch legacy recovery storage when switching to an admitted cached runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeHomeWithDatabase({ fromVersion: packageJson.version });
        const points = pointsDirOf(path, home.baseDir);
        yield* fs.writeFileString(points, "legacy recovery storage");
        const digest = yield* archiveSha256;
        const run = yield* runFakeUpdate({
          version: `${nextVersion()}-atli.1`,
          admission: { archiveSha256: digest },
          cachedDigest: digest,
          baseDir: home.baseDir,
        });
        assert.equal(run.exit._tag, "Success", failureReason(run.exit));
        assert.equal(yield* fs.readFileString(points), "legacy recovery storage");
        assert.isFalse(run.commands.some(([command]) => command === "tar"));
      }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );
});

it.layer(NodeServices.layer)("t3 update with a service whose home it cannot read", (it) => {
  it.effect("says the service's home could not be determined, not that it serves another", () =>
    Effect.gen(function* () {
      yield* withoutTerminals;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const targetVersion = "99.0.0";
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      const unitPath = path.join(baseDir, "t3code.service");
      // A unit that names no home T3 Code can read, such as a quoted Environment= line.
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: true,
          current: false,
          problems: [],
          unitPath,
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          input.args?.includes("--version") === true
            ? Effect.succeed(processOutput(`t3 v${targetVersion}\n`))
            : input.args?.includes("__service-preflight") === true
              ? unrelatedLsof.run(input).pipe(
                  Effect.map((result) => ({
                    ...result,
                    stdout: JSON.stringify({
                      status: "ready",
                      version: targetVersion,
                      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                    }),
                  })),
                )
              : unrelatedLsof.run(input),
      });

      const output = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowUnadmitted: false,
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(output, "another T3 home");
      assert.include(
        output,
        `A background service definition was found, but its T3 home could not be determined, so it was left unchanged. Check ${unitPath}.`,
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});

it.layer(NodeServices.layer)("t3 update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason = "This database has migrations that t3@0.1.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.1.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.1.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "t3@0.1.8 could not confirm it supports this database (its check exited with code 1), so t3 did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });
      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`t3 v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowDowngrade: true,
        allowUnadmitted: false,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(
        error?.message,
        failure === undefined ? undefined : `Not switching to t3@${targetVersion}: ${failure}`,
      );
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(preflightArgs, [
        [
          "__service-preflight",
          "--database-path",
          databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("suggests rerunning with --github-token when an unauthenticated release 404s", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-404-" });
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "t3code.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        allowUnadmitted: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
                ),
              ),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.equal(
        error.message,
        "No release archive was found for t3@99.0.0. If it's behind auth, run `t3 update 99.0.0 --yes --github-token $(gh auth token)`.",
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("does not blame GH_TOKEN when a custom release base URL answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-mirror-401-" });
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        allowUnadmitted: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                assert.isUndefined(request.headers.authorization);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(error.message, "GitHub rejected");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        GH_TOKEN: "gh-secret",
        T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code",
      }),
    ),
  );
});
