// @effect-diagnostics nodeBuiltinImport:off - node:path.win32 stands in for a Windows host in one test.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as NodePath from "node:path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import {
  ADMITTED_ARCHIVE_MISMATCH_STEP,
  findPosixLauncher,
  isVersionExecutable,
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  type PinnedRuntimeProgress,
  posixLauncherScript,
  prunePinnedRuntimes,
  syncPinnedRuntimeLaunchers,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "./pinnedRuntime.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const version = "1.2.3";
const archiveName = `t3-${version}-linux-x64.tar.gz`;
const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveHex = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );
const validChecksums = archiveHex(archiveBytes).pipe(
  Effect.map((hex) => `${hex}  ${archiveName}\n`),
);
const releaseHttpClient = (checksums: string, requests: string[] = []) =>
  HttpClient.make((request) => {
    requests.push(request.url);
    const body = new URL(request.url).pathname.endsWith("/SHA256SUMS") ? checksums : archiveBytes;
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
  });
const extractingRunner = (fs: FileSystem.FileSystem, path: Path.Path, commands: string[] = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n").pipe(Effect.orDie);
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

// The real filesystem with every rename recorded and routed through `onRename`
// first, so a test can fail or hold one specific move of a runtime swap.
const renameHookedFs = (
  fs: FileSystem.FileSystem,
  renames: Array<readonly [string, string]>,
  onRename: (from: string, to: string) => Effect.Effect<void, PlatformError.PlatformError>,
): FileSystem.FileSystem => ({
  ...fs,
  rename: (from, to) =>
    Effect.sync(() => renames.push([from, to])).pipe(
      Effect.andThen(onRename(from, to)),
      Effect.andThen(fs.rename(from, to)),
    ),
});
const renameRefused = (from: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "rename",
      pathOrDescriptor: from,
    }),
  );

it.layer(NodeServices.layer)("ensurePinnedRuntimeInstalled", (it) => {
  it.effect("installs the verified release archive as the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-" });
      const requests: string[] = [];
      const commands: string[] = [];
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        releaseBaseUrl: "https://releases.example/download",
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "t3"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `https://releases.example/download/v${version}/SHA256SUMS`,
        `https://releases.example/download/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.equal(
        yield* fs.readFileString(path.join(paths.versionDir, ".archive-sha256")),
        `${yield* archiveHex(archiveBytes)}\n`,
      );
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "t3-runtime-archive")));
    }),
  );

  // A complete runtime already on disk, optionally recording the archive digest
  // it was unpacked from. Its executable is marked so a reinstall is visible.
  const seedCachedRuntime = (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    baseDir: string,
    recordedDigest: string | undefined,
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(paths.versionDir, { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "cached\n");
      yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
      if (recordedDigest !== undefined) {
        yield* fs.writeFileString(
          path.join(paths.versionDir, ".archive-sha256"),
          `${recordedDigest}\n`,
        );
      }
      return paths;
    });

  it.effect.each([
    ["the admitted digest", true],
    ["no digest, for an official version", false],
  ] as const)("reuses a cached runtime that records %s", ([, admitted]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-cached-" });
      const digest = yield* archiveHex(archiveBytes);
      const finalPaths = yield* seedCachedRuntime(
        fs,
        path,
        baseDir,
        admitted ? digest.toUpperCase() : undefined,
      );
      const requests: string[] = [];
      const progress: PinnedRuntimeProgress[] = [];
      const validated: string[] = [];

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        admittedArchiveSha256: admitted ? digest : undefined,
        runner: extractingRunner(fs, path),
        validate: (paths) => Effect.sync(() => validated.push(paths.versionDir)),
        onProgress: (event) => progress.push(event),
      });

      assert.deepEqual(installed, finalPaths);
      assert.deepEqual(requests, []);
      assert.deepEqual(progress, [{ stage: "cached" }]);
      assert.deepEqual(validated, [finalPaths.versionDir]);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "cached\n");
    }),
  );

  it.effect.each([
    ["records no digest", undefined],
    ["records another digest", "0".repeat(64)],
  ] as const)(
    "reinstalls from the admitted archive when the cached runtime %s",
    ([, recordedDigest]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-unadmitted-" });
        const digest = yield* archiveHex(archiveBytes);
        const finalPaths = yield* seedCachedRuntime(fs, path, baseDir, recordedDigest);
        const requests: string[] = [];
        const validated: string[] = [];
        const renames: Array<readonly [string, string]> = [];

        const installed = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs: renameHookedFs(fs, renames, () => Effect.void),
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(yield* validChecksums, requests),
          releaseBaseUrl: "https://releases.example/download",
          admittedArchiveSha256: digest,
          runner: extractingRunner(fs, path),
          validate: (paths) => Effect.sync(() => validated.push(paths.versionDir)),
        });

        assert.deepEqual(installed, finalPaths);
        assert.deepEqual(requests, [
          `https://releases.example/download/v${version}/SHA256SUMS`,
          `https://releases.example/download/v${version}/${archiveName}`,
        ]);
        // Only the freshly unpacked staging tree was validated, never the cache.
        assert.lengthOf(validated, 1);
        assert.notEqual(validated[0], finalPaths.versionDir);
        assert.equal(yield* fs.readFileString(finalPaths.entryPath), "#!/bin/sh\n");
        assert.equal(
          yield* fs.readFileString(path.join(finalPaths.versionDir, ".archive-sha256")),
          `${digest}\n`,
        );
        // The cached runtime was set aside and the staged one published in its
        // place; the set-aside tree is then removed, and no staging tree remains.
        const stagingDir = validated[0]!;
        assert.deepEqual(renames, [
          [finalPaths.versionDir, `${stagingDir}-replaced`],
          [stagingDir, finalPaths.versionDir],
        ]);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(finalPaths.versionDir)), [version]);
      }),
  );

  // Reads every file of a runtime tree, so a test can prove it is untouched.
  const snapshotTree = (fs: FileSystem.FileSystem, path: Path.Path, dir: string) =>
    Effect.gen(function* () {
      const entries = (yield* fs.readDirectory(dir, { recursive: true })).toSorted();
      const files: Array<readonly [string, string]> = [];
      for (const entry of entries) {
        const info = yield* fs.stat(path.join(dir, entry));
        if (info.type === "File") {
          files.push([entry, yield* fs.readFileString(path.join(dir, entry))]);
        }
      }
      return files;
    });

  it.effect.each([
    ["records no digest", "the admitted digest mismatches", undefined, "mismatch"],
    ["records no digest", "validation fails", undefined, "validate"],
    ["records another digest", "the admitted digest mismatches", "0".repeat(64), "mismatch"],
    ["records another digest", "validation fails", "0".repeat(64), "validate"],
  ] as const)(
    "keeps a complete cached runtime that %s intact when its replacement fails because %s",
    ([, , recordedDigest, failure]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-keep-cached-" });
        const finalPaths = yield* seedCachedRuntime(fs, path, baseDir, recordedDigest);
        yield* fs.writeFileString(path.join(finalPaths.versionDir, "native.node"), "native\n");
        const before = yield* snapshotTree(fs, path, finalPaths.versionDir);
        const validated: string[] = [];

        const error = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(yield* validChecksums),
          admittedArchiveSha256:
            failure === "mismatch" ? "1".repeat(64) : yield* archiveHex(archiveBytes),
          runner: extractingRunner(fs, path),
          validate: (paths) =>
            Effect.sync(() => validated.push(paths.versionDir)).pipe(
              Effect.andThen(
                Effect.fail(new PinnedRuntimeInstallError({ step: "validating the runtime" })),
              ),
            ),
        }).pipe(Effect.flip);

        assert.instanceOf(error, PinnedRuntimeInstallError);
        if (failure === "mismatch") {
          assert.equal(error.step, ADMITTED_ARCHIVE_MISMATCH_STEP);
          assert.deepEqual(validated, []);
        } else {
          assert.equal(error.step, "validating the runtime");
          // Only the staged replacement was validated, never the cached runtime.
          assert.lengthOf(validated, 1);
          assert.notEqual(validated[0], finalPaths.versionDir);
        }
        assert.deepEqual(yield* snapshotTree(fs, path, finalPaths.versionDir), before);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(finalPaths.versionDir)), [version]);
      }),
  );

  // The swap itself: a validated replacement for an unadmitted cached runtime
  // whose renames fail after (publish) or before (set aside) the cache moves.
  it.effect.each([
    ["publishing the replacement", "publish", "publishing the pinned runtime"],
    ["setting the cached runtime aside", "aside", "setting aside the unadmitted pinned runtime"],
  ] as const)(
    "restores the cached runtime when %s fails during the swap",
    ([, failing, expectedStep]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-swap-fail-" });
        const finalPaths = yield* seedCachedRuntime(fs, path, baseDir, undefined);
        yield* fs.writeFileString(path.join(finalPaths.versionDir, "native.node"), "native\n");
        const before = yield* snapshotTree(fs, path, finalPaths.versionDir);
        const validated: string[] = [];
        const renames: Array<readonly [string, string]> = [];
        const isPublish = (from: string, to: string) =>
          to === finalPaths.versionDir &&
          path.basename(from).startsWith(".staging-") &&
          !from.endsWith("-replaced");
        const isAside = (from: string, to: string) =>
          from === finalPaths.versionDir && to.endsWith("-replaced");

        const error = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs: renameHookedFs(fs, renames, (from, to) =>
            (failing === "publish" ? isPublish(from, to) : isAside(from, to))
              ? renameRefused(from)
              : Effect.void,
          ),
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(yield* validChecksums),
          admittedArchiveSha256: yield* archiveHex(archiveBytes),
          runner: extractingRunner(fs, path),
          validate: (paths) => Effect.sync(() => validated.push(paths.versionDir)),
        }).pipe(Effect.flip);

        assert.instanceOf(error, PinnedRuntimeInstallError);
        assert.equal(error.step, expectedStep);
        assert.lengthOf(validated, 1);
        const stagingDir = validated[0]!;
        const asideDir = `${stagingDir}-replaced`;
        assert.deepEqual(
          renames,
          failing === "publish"
            ? [
                [finalPaths.versionDir, asideDir],
                [stagingDir, finalPaths.versionDir],
                [asideDir, finalPaths.versionDir],
              ]
            : [[finalPaths.versionDir, asideDir]],
        );
        // The cached runtime is back in place byte for byte, and neither the
        // staged replacement nor a set-aside tree is left behind.
        assert.deepEqual(yield* snapshotTree(fs, path, finalPaths.versionDir), before);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(finalPaths.versionDir)), [version]);
      }),
  );

  it.effect("finishes the swap it is interrupted in, leaving the complete replacement", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-swap-interrupt-" });
      const finalPaths = yield* seedCachedRuntime(fs, path, baseDir, undefined);
      const digest = yield* archiveHex(archiveBytes);
      const publishing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const renames: Array<readonly [string, string]> = [];

      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs: renameHookedFs(fs, renames, (from, to) =>
          to === finalPaths.versionDir &&
          path.basename(from).startsWith(".staging-") &&
          !from.endsWith("-replaced")
            ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        ),
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        admittedArchiveSha256: digest,
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);

      // The cached runtime is set aside and the publish is held; the interrupt
      // is requested (synchronously, by starting the interrupter immediately)
      // before the publish is allowed to finish.
      yield* Deferred.await(publishing);
      const interrupter = yield* Fiber.interrupt(install).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      const exit = yield* Fiber.await(install);
      yield* Fiber.join(interrupter);

      assert.isTrue(Exit.hasInterrupts(exit));
      // The swap ran to completion: the admitted runtime is in place, complete,
      // and the set-aside and staging trees are gone.
      assert.lengthOf(renames, 2);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "#!/bin/sh\n");
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
      assert.equal(
        yield* fs.readFileString(path.join(finalPaths.versionDir, ".archive-sha256")),
        `${digest}\n`,
      );
      assert.deepEqual(yield* fs.readDirectory(path.dirname(finalPaths.versionDir)), [version]);
    }),
  );

  it.effect(
    "refuses, and does not switch to, a cached runtime the admitted archive does not match",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-unadmitted-" });
        yield* seedCachedRuntime(fs, path, baseDir, yield* archiveHex(archiveBytes));

        const error = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(yield* validChecksums),
          admittedArchiveSha256: "1".repeat(64),
          runner: extractingRunner(fs, path),
          validate: () => Effect.die("must not validate an unadmitted runtime"),
        }).pipe(Effect.flip);

        assert.instanceOf(error, PinnedRuntimeInstallError);
        assert.equal(error.step, ADMITTED_ARCHIVE_MISMATCH_STEP);
      }),
  );

  it.effect.each([true, false])(
    "reports bytes before completion, then verifies and extracts (known size: %s)",
    (knownSize) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-" });
        const firstChunk = yield* Deferred.make<void>();
        let archiveController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const checksums = yield* validChecksums;
        const progress: PinnedRuntimeProgress[] = [];
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url.endsWith("/SHA256SUMS")
                ? new Response(checksums)
                : new Response(
                    new ReadableStream({
                      start(controller) {
                        archiveController = controller;
                        controller.enqueue(archiveBytes.slice(0, 4));
                      },
                    }),
                    { headers: knownSize ? { "content-length": String(archiveBytes.length) } : {} },
                  ),
            ),
          ),
        );
        const install = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: client,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
          onProgress: (event) => {
            progress.push(event);
            if (event.stage === "download" && event.received === 4) {
              Deferred.doneUnsafe(firstChunk, Effect.void);
            }
          },
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(firstChunk);
        assert.deepEqual(progress.at(-1), {
          stage: "download",
          received: 4,
          total: knownSize ? archiveBytes.length : undefined,
        });
        assert.isFalse(progress.some((event) => event.stage === "extract"));
        assert.isDefined(archiveController);
        archiveController!.enqueue(archiveBytes.slice(4));
        archiveController!.close();
        const installed = yield* Fiber.join(install);
        assert.deepEqual(progress.slice(-4), [
          { stage: "download", received: archiveBytes.length, total: archiveBytes.length },
          { stage: "verify" },
          { stage: "extract" },
          { stage: "validate" },
        ]);
        assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      }),
  );

  it.effect("cleans up an interrupted download without reporting verification or extraction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-progress-failed-" });
      const checksums = yield* validChecksums;
      const progress: PinnedRuntimeProgress[] = [];
      let cancelled = false;
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/SHA256SUMS")
              ? new Response(checksums)
              : new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(archiveBytes.slice(0, 4));
                    },
                    cancel() {
                      cancelled = true;
                    },
                  }),
                ),
          ),
        ),
      );
      const firstChunk = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: client,
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate an interrupted archive"),
        onProgress: (event) => {
          progress.push(event);
          if (event.stage === "download" && event.received === 4)
            Deferred.doneUnsafe(firstChunk, Effect.void);
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstChunk);
      // Nothing is staged mid-download, so an age-based prune elsewhere cannot remove it.
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
      yield* Fiber.interrupt(install);
      assert.deepEqual(progress.at(-1), { stage: "download", received: 4, total: undefined });
      assert.isTrue(progress.every((event) => event.stage === "download"));
      assert.isTrue(cancelled);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("reports a release that lists an archive it does not serve as unpublished", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-missing-" });
      const checksums = yield* validChecksums;
      const failsWith = (status: number) =>
        ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/SHA256SUMS")
                  ? new Response(checksums)
                  : new Response("", { status }),
              ),
            ),
          ),
          // "404" in the mirror's path must not read a server error as a missing release.
          releaseBaseUrl: "https://updates.example.com/404/t3code",
          runner: extractingRunner(fs, path),
          validate: () => Effect.die("must not validate a missing archive"),
        }).pipe(Effect.flip);
      assert.isTrue(isUnpublishedRelease(yield* failsWith(404)));
      assert.isFalse(isUnpublishedRelease(yield* failsWith(403)));
    }),
  );

  it.effect("retries a release download that GitHub answers with a gateway timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-retry-" });
      const checksums = yield* validChecksums;
      const requests: string[] = [];
      const gatewayTimeoutServed = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          requests.push(request.url);
          const isChecksums = request.url.endsWith("/SHA256SUMS");
          if (requests.length === 1) {
            Deferred.doneUnsafe(gatewayTimeoutServed, Effect.void);
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("", { status: 504 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(isChecksums ? checksums : archiveBytes),
            ),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(gatewayTimeoutServed);
      yield* TestClock.adjust(Duration.seconds(2));
      const paths = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.equal(requests.filter((url) => url.endsWith("/SHA256SUMS")).length, 2);
    }),
  );

  it.effect.each([
    { name: "body fails after the host answered", first: "body fails", honorsRange: true },
    {
      name: "body stalls and its resume ends early",
      first: "body stalls",
      honorsRange: true,
      shortResume: true,
    },
    { name: "body stalls on a host that ignores Range", first: "body stalls", honorsRange: false },
    { name: "response headers stall", first: "headers stall", honorsRange: true },
    {
      name: "whole body arrives and then stalls",
      first: "body stalls",
      honorsRange: true,
      wholeArchive: true,
    },
  ] as const)("resumes a release archive download when its $name", (row) =>
    Effect.gen(function* () {
      const { first, honorsRange } = row;
      const shortResume = "shortResume" in row;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-retry-body-" });
      const checksums = yield* validChecksums;
      const ranges: Array<string | undefined> = [];
      const checksumRanges: Array<string | undefined> = [];
      const progress: PinnedRuntimeProgress[] = [];
      const checksumsRequested = yield* Deferred.make<void>();
      const archiveRequested = yield* Deferred.make<void>();
      const shortResumeRequested = yield* Deferred.make<void>();
      const total = archiveBytes.length;
      const heldBytes = "wholeArchive" in row ? archiveBytes : archiveBytes.slice(0, 4);
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            checksumRanges.push(request.headers["range"]);
            const response = HttpClientResponse.fromWeb(request, new Response(checksums));
            if (checksumRanges.length > 1) return Effect.succeed(response);
            Deferred.doneUnsafe(checksumsRequested, Effect.void);
            // The checksums fail once after a prefix, which their retry must not resume from.
            const failingBody = Stream.concat(
              Stream.make(new TextEncoder().encode(checksums).slice(0, 8)),
              Stream.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({ request, response }),
                }),
              ),
            );
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: failingBody } }),
              ),
            );
          }
          const range = request.headers["range"];
          ranges.push(range);
          if (ranges.length > 1) {
            const start = honorsRange ? Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0) : 0;
            // A short resume stops one byte early; the next retry asks for that byte.
            const end = shortResume && ranges.length === 2 ? total - 1 : total;
            const response = HttpClientResponse.fromWeb(
              request,
              start >= total
                ? new Response("", {
                    status: 416,
                    headers: { "content-range": `bytes */${total}` },
                  })
                : start > 0
                  ? new Response(archiveBytes.slice(start, end), {
                      status: 206,
                      headers: { "content-range": `bytes ${start}-${end - 1}/${total}` },
                    })
                  : new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
            );
            if (end === total) return Effect.succeed(response);
            Deferred.doneUnsafe(shortResumeRequested, Effect.void);
            // An Effect stream keeps the body, and so the retry wait after it, on the test clock.
            const body = Stream.make(archiveBytes.slice(start, end));
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: body } }),
              ),
            );
          }
          Deferred.doneUnsafe(archiveRequested, Effect.void);
          if (first === "headers stall") return Effect.never;
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
          );
          const failingBody = Stream.concat(
            Stream.make(heldBytes),
            first === "body stalls"
              ? Stream.never
              : Stream.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.DecodeError({ request, response }),
                  }),
                ),
          );
          // TestClock follows the work a woken sleep starts, so one adjust reaches the retry wait.
          return Effect.sleep("1 second").pipe(
            Effect.as<HttpClientResponse.HttpClientResponse>(
              Object.create(response, { stream: { value: failingBody } }),
            ),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
        onProgress: (event) => progress.push(event),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(checksumsRequested);
      yield* TestClock.adjust(Duration.seconds(3));
      yield* Deferred.await(archiveRequested);
      // The one-minute stall bound, then the first two-second retry backoff.
      yield* TestClock.adjust(Duration.seconds(first === "body fails" ? 3 : 63));
      if (shortResume) {
        yield* Deferred.await(shortResumeRequested);
        // Its one-second delay, then the second, four-second backoff.
        yield* TestClock.adjust(Duration.seconds(5));
      }
      const paths = yield* Fiber.join(install);
      assert.deepEqual(checksumRanges, [undefined, undefined]);
      assert.deepEqual(ranges, [
        undefined,
        first === "headers stall" ? undefined : `bytes=${heldBytes.length}-`,
        ...(shortResume ? [`bytes=${total - 1}-`] : []),
      ]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.deepEqual(
        progress.findLast((event) => event.stage === "download"),
        {
          stage: "download",
          received: total,
          total,
        },
      );
    }),
  );

  it.effect("fails at once when the release host cannot be reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-offline-" });
      let requests = 0;
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          requests += 1;
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            }),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate without a download"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(requests, 1);
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-bad-" });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(`${"0".repeat(64)}  ${archiveName}\n`),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unverified archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "verifying the t3 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("refuses a release-verified archive that is not the admitted one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-pinned-archive-unadmitted-",
      });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        admittedArchiveSha256: "0".repeat(64),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unadmitted archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, ADMITTED_ARCHIVE_MISMATCH_STEP);
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      let validatedDirectory = "";

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validatedDirectory = staging.versionDir;
            assert.isFalse(yield* fs.exists(finalPaths.versionDir));
            assert.isTrue(yield* fs.exists(staging.entryPath));
          }).pipe(Effect.orDie),
      });

      assert.notEqual(validatedDirectory, finalPaths.versionDir);
      assert.deepEqual(installed, finalPaths);
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
    }),
  );

  it.effect("removes staging and leaves no final runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () =>
          Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" })),
      }).pipe(Effect.flip);

      assert.isFalse(yield* fs.exists(finalPaths.versionDir));
      assert.deepEqual(
        (yield* fs.readDirectory(path.dirname(finalPaths.versionDir))).filter((entry) =>
          entry.startsWith(".staging-"),
        ),
        [],
      );
    }),
  );

  it.effect("replaces an incomplete pinned runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(finalPaths.versionDir, "partial"), "incomplete\n");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.isFalse(yield* fs.exists(path.join(finalPaths.versionDir, "partial")));
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
    }),
  );

  it.effect("reuses a cached runtime under a mirror only while the mirror lists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-mirror-" });
      const cached = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(cached.entryPath), { recursive: true });
      yield* fs.writeFileString(cached.entryPath, "#!/bin/sh\n");
      yield* fs.writeFileString(cached.sentinelPath, `${version}\n`);
      const install = (checksums: string, requests: string[]) =>
        ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(checksums, requests),
          // A signed mirror URL keeps its query on every file it serves.
          releaseBaseUrl: "https://updates.example.com/t3code/?token=abc",
          requirePublishedRelease: true,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });

      const withdrawn = yield* install("", []).pipe(Effect.flip);
      assert.include(withdrawn.message, `finding ${archiveName} in the t3 release checksums`);
      const requests: string[] = [];
      assert.equal((yield* install(yield* validChecksums, requests)).entryPath, cached.entryPath);
      // Listed, so the cached runtime is used without downloading it again.
      assert.deepEqual(requests, [
        `https://updates.example.com/t3code/v${version}/SHA256SUMS?token=abc`,
      ]);
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(finalPaths.entryPath), { recursive: true });
      yield* fs.writeFileString(finalPaths.entryPath, "broken\n");
      yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);

      let validations = 0;
      const requests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path),
        validate: (paths) =>
          Effect.gen(function* () {
            validations += 1;
            const source = yield* fs.readFileString(paths.entryPath).pipe(Effect.orDie);
            if (source === "broken\n") {
              return yield* new PinnedRuntimeInstallError({ step: "validating the runtime" });
            }
          }),
      }).pipe(Effect.flip);

      assert.equal(validations, 1);
      assert.deepEqual(requests, []);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "broken\n");
    }),
  );

  it.effect("downloads draft preview release assets via the GitHub API when authenticated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-" });
      const previewVersion = "1.2.4-preview.20261112.4603";
      const previewArchive = `t3-${previewVersion}-linux-x64.tar.gz`;
      const checksums = `${yield* archiveHex(archiveBytes)}  ${previewArchive}\n`;
      const requests: Array<{
        readonly url: string;
        readonly accept: string | undefined;
        readonly authorization: string | undefined;
      }> = [];
      const httpClient = HttpClient.make((request) => {
        requests.push({
          url: request.url,
          accept: request.headers.accept,
          authorization: request.headers.authorization,
        });
        if (
          request.url ===
          "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=100&page=1"
        ) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json([
                {
                  tag_name: `v${previewVersion}`,
                  draft: true,
                  assets: [
                    {
                      name: "SHA256SUMS",
                      url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101",
                    },
                    {
                      name: previewArchive,
                      url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102",
                    },
                  ],
                },
              ]),
            ),
          );
        }
        if (request.url === "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
        }
        if (request.url === "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(archiveBytes)));
        }
        return Effect.die(`unexpected url ${request.url}`);
      });

      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version: previewVersion,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient,
        githubToken: "gh-secret",
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.equal(paths.entryPath, path.join(paths.versionDir, "t3"));
      assert.deepEqual(requests, [
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=100&page=1",
          accept: "application/vnd.github+json",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101",
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102",
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
      ]);
    }),
  );

  it.effect.each([
    { version: "1.2.4-preview.20261112.9999", repository: "pingdotgg/t3code" },
    { version: "1.2.4-atli.2", repository: "atlitech/skald-code" },
  ])(
    "treats a missing $version release in its GitHub repository as unpublished",
    ({ version, repository }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-missing-" });
        const httpClient = HttpClient.make((request) => {
          if (new URL(request.url).hostname === "github.com")
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
            );
          assert.equal(new URL(request.url).pathname, `/repos/${repository}/releases`);
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([])));
        });

        const error = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient,
          githubToken: "gh-secret",
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        }).pipe(Effect.flip);

        assert.isTrue(isUnpublishedRelease(error));
      }),
  );
});

it("isVersionExecutable accepts only <version>/t3, never another drive or program", () => {
  const win32 = NodePath.win32 as unknown as Path.Path;
  assert.isTrue(isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\t3.exe"));
  assert.isFalse(isVersionExecutable(win32, "C:\\t3\\versions", "D:\\t3.exe"));
  assert.isFalse(
    isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\node.exe"),
  );
});

it.layer(NodeServices.layer)("prunePinnedRuntimes", (it) => {
  const lsofRunner = (stdout: string) =>
    ProcessRunner.ProcessRunner.of({
      run: () =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    });

  const setup = Effect.fn(function* (versions: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-prune-" });
    const versionsDir = path.join(baseDir, "runtime", "versions");
    const now = Duration.toMillis(Duration.days(1));
    yield* TestClock.setTime(now);
    const install = Effect.fn(function* (
      version: string,
      completed: "long ago" | "just now" | "never" = "long ago",
    ) {
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t3"), "");
      if (completed === "never") return;
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      const at = completed === "just now" ? now : 0;
      yield* fs.utimes(sentinel, at, at);
    });
    for (const version of versions) yield* install(version);
    return { baseDir, versionsDir, install };
  });

  it.effect("removes only completed runtimes nothing references", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup([
        "1.0.0",
        "1.1.0",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "2.1.0",
      ]);
      // A downgrade another process installed but has not pointed anything at yet.
      yield* install("0.5.0", "just now");
      yield* install("1.0.1", "never");
      yield* install(".staging-abc", "never");
      yield* install(".pruned-0.8.0");
      yield* install("other", "never");
      yield* fs.symlink(path.join(versionsDir, "other"), path.join(versionsDir, "0.9.0"));
      const binDir = path.join(baseDir, "bin");
      const customBinDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.makeDirectory(customBinDir);
      // Chained: the launcher reaches its runtime through a second link.
      yield* fs.symlink(path.join(versionsDir, "1.2.0", "t3"), path.join(baseDir, "alias-t3"));
      yield* fs.symlink(path.join(baseDir, "alias-t3"), path.join(binDir, "t3"));
      yield* fs.symlink(path.join(versionsDir, "1.2.5", "t3"), path.join(customBinDir, "t3"));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "launchers"),
        `${path.join(customBinDir, "t3")}\n`,
      );
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.4.0",
          update: { id: "u", fromVersion: "1.4.0", targetVersion: "1.5.0", status: "rolled-back" },
        }),
      );

      const removed = yield* prunePinnedRuntimes({
        baseDir,
        keep: ["2.0.0"],
        references: [`ExecStart=${path.join(versionsDir, "1.3.5", "t3")} __service-launcher`],
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner(`p42\nftxt\nn${path.join(versionsDir, "1.3.0", "t3")}\n`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: binDir }),
      );

      // 1.2.0 is the default launcher, 1.2.5 a recorded one, 1.3.0 running, 1.3.5 in the unit,
      // 1.4.0 active, 1.5.0 the rolled-back target, 2.0.0 the caller's, 0.5.0 just installed.
      // Being newer than the caller's version does not keep 2.1.0.
      assert.deepEqual(removed.toSorted(), ["0.8.0", "1.0.0", "1.1.0", "2.1.0"]);
      // The launcher found on PATH is remembered for a service that cannot see it.
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "runtime", "launchers")),
        `${path.join(customBinDir, "t3")}\n\n${path.join(binDir, "t3")}\n`,
      );
      assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
        ".staging-abc",
        "0.5.0",
        "0.9.0",
        "1.0.1",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "other",
      ]);
    }),
  );

  it.effect("removes the runtime a committed update replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* setup(["1.0.0", "1.1.0"]);
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: { id: "u", fromVersion: "1.0.0", targetVersion: "1.1.0", status: "committed" },
        }),
      );

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["1.1.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.0.0"]);
    }),
  );

  it.effect("removes a staging directory an interrupted install abandoned long ago", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup(["1.0.0"]);
      yield* install(".staging-abc", "never");
      yield* fs.utimes(path.join(versionsDir, ".staging-abc"), 0, 0);

      yield* prunePinnedRuntimes({ baseDir, keep: ["1.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["1.0.0"]);
    }),
  );

  it.effect.each([
    { name: "its directory is on PATH", onPath: true, recorded: false, linkedHome: false },
    {
      name: "an earlier prune recorded its entry as a launcher",
      onPath: false,
      recorded: true,
      linkedHome: false,
    },
    {
      name: "its real directory in a symlinked home is on PATH",
      onPath: true,
      recorded: false,
      linkedHome: true,
    },
  ])("removes a runtime only its own entry names when $name", ({ onPath, recorded, linkedHome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const binDir = path.join(baseDir, "bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.symlink(path.join(versionsDir, "1.1.0", "t3"), path.join(binDir, "t3"));
      const ownDir = path.join(versionsDir, "1.0.0");
      if (recorded) {
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(ownDir, "t3")}\n`,
        );
      }

      const home = linkedHome
        ? path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-link-" }), "home")
        : baseDir;
      if (linkedHome) yield* fs.symlink(baseDir, home);

      // The launch agent puts the running runtime's own directory on PATH.
      const removed = yield* prunePinnedRuntimes({ baseDir: home, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("p1\nftxt\nn/sbin/launchd\n"),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_INSTALL_BIN_DIR: binDir,
          PATH: onPath ? `${ownDir}:/usr/bin:/bin` : "/usr/bin:/bin",
        }),
      );
      assert.deepEqual(removed, ["1.0.0"]);
    }),
  );

  it.effect.each([
    { name: "a launcher inside the versions directory", via: "bin" as const },
    { name: "a PATH directory linked to its version directory", via: "linked dir" as const },
    {
      name: "a PATH directory in the versions directory linked to its version directory",
      via: "linked versions dir" as const,
    },
  ])("keeps a runtime $name names", ({ via }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      let pathDirs = "/usr/bin:/bin";
      if (via === "bin") {
        // The installer accepts any bin directory, including one under the versions directory.
        const binDir = path.join(versionsDir, "bin");
        yield* fs.makeDirectory(binDir);
        yield* fs.symlink(path.join(versionsDir, "1.0.0", "t3"), path.join(binDir, "t3"));
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(binDir, "t3")}\n`,
        );
      } else {
        const linkedDir = path.join(via === "linked dir" ? baseDir : versionsDir, "current");
        yield* fs.symlink(path.join(versionsDir, "1.0.0"), linkedDir);
        pathDirs = `${linkedDir}:${pathDirs}`;
      }

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("p1\nftxt\nn/sbin/launchd\n"),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: pathDirs }),
      );
      assert.deepEqual(removed, ["1.1.0"]);
    }),
  );

  it.effect.each([
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t", cut: "" },
    // Another process's append is cut short after prune reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("remembers a launcher found on PATH after $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const binDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.symlink(path.join(versionsDir, "1.0.0", "t3"), path.join(binDir, "t3"));
      const launchersFile = path.join(baseDir, "runtime", "launchers");
      yield* fs.writeFileString(launchersFile, recorded);
      const prune = (environment: Record<string, string>) =>
        prunePinnedRuntimes({ baseDir, keep: [] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.HomeDirectory, baseDir),
        );

      yield* prune({ PATH: binDir }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  file === launchersFile
                    ? fs.writeFileString(file, cut, { flag: "a" })
                    : Effect.void,
                ),
              ),
        }),
      );
      // A service that cannot see the interactive PATH.
      const removed = yield* prune({});

      assert.deepEqual(removed, []);
      assert.isTrue(yield* fs.exists(path.join(versionsDir, "1.0.0", "t3")));
    }),
  );

  it.effect("matches a Windows shim whatever its casing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const shim = path.join(baseDir, "t3.cmd");
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(versionsDir, "1.0.0", "t3.exe").toUpperCase()}" %*`,
      );
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${shim}\n`);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("C:\\Windows\\explorer.exe\n"),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.1.0"]);
    }),
  );

  it.effect.each([
    { name: "the process list is unavailable", state: undefined, lsof: "" },
    { name: "the service state is unparseable", state: "{", lsof: "p1\nftxt\nn/sbin/launchd\n" },
    {
      name: "the service state cannot be read",
      state: null,
      lsof: "p1\nftxt\nn/sbin/launchd\n",
    },
  ])("keeps everything when $name", ({ state, lsof }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0"]);
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      if (state === null) yield* fs.makeDirectory(statePath);
      else if (state !== undefined) yield* fs.writeFileString(statePath, state);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner(lsof)),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: baseDir }),
      );
      assert.deepEqual(removed, []);
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["1.0.0"]);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a runtime a process runs through a symlink",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
        const entry = path.join(versionsDir, "1.0.0", "t3");
        // Multicall coreutils (Ubuntu's uutils) refuse to run renamed, so copy Node instead.
        yield* fs.copyFile(process.execPath, entry);
        yield* fs.chmod(entry, 0o755);
        const link = path.join(baseDir, "t3");
        yield* fs.symlink(entry, link);
        // Its argv names only the link, as with `t3 serve` run from PATH. Removing the link after
        // spawning leaves the process's executable as the only reference.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make(link, ["-e", "setTimeout(() => {}, 30_000)"]));
        yield* fs.remove(link);

        const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: baseDir }),
          Effect.provide(ProcessRunner.layer),
        );
        assert.deepEqual(removed, ["1.1.0"]);
      }),
  );
});

it.layer(NodeServices.layer)("syncPinnedRuntimeLaunchers", (it) => {
  it.effect.each([
    { platform: "linux", script: false },
    { platform: "linux", script: true },
    { platform: "win32", script: false },
  ] as const)(
    "continues past an unwritable launcher and preserves foreign installs on $platform (script: $script)",
    ({ platform, script }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launcher-sync-" });
        const baseDir = path.join(root, "home");
        const old = pinnedRuntimePaths(path, baseDir, "1.0.0", platform);
        const current = pinnedRuntimePaths(path, baseDir, version, platform);
        const foreign = pinnedRuntimePaths(path, path.join(root, "other-home"), "1.0.0", platform);
        for (const paths of [old, current, foreign]) {
          yield* fs.makeDirectory(paths.versionDir, { recursive: true });
          yield* fs.writeFileString(paths.entryPath, "executable");
        }
        const name = platform === "win32" ? "t3.cmd" : "t3";
        const blocked = path.join(root, "blocked", name);
        const discovered = path.join(root, "custom-bin", name);
        const foreignLauncher = path.join(root, "foreign-bin", name);
        const copy = path.join(root, "copy", name);
        const registered = path.join(root, "registered", name);
        for (const [launcher, target] of [
          [blocked, old.entryPath],
          [discovered, old.entryPath],
          [registered, old.entryPath],
          [foreignLauncher, foreign.entryPath],
        ] as const) {
          yield* fs.makeDirectory(path.dirname(launcher));
          yield* platform === "win32"
            ? fs.writeFileString(launcher, `@echo off\r\n"${target}" %*`)
            : script
              ? fs.writeFileString(launcher, posixLauncherScript(target))
              : fs.symlink(target, launcher);
        }
        yield* fs.makeDirectory(path.dirname(copy));
        yield* fs.writeFileString(copy, "a standalone executable");
        const registry = path.join(baseDir, "runtime", "launchers");
        yield* fs.writeFileString(
          registry,
          [blocked, registered, foreignLauncher, copy].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "service-state.json"),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: version,
          }),
        );
        const renames: Array<readonly [string, string]> = [];
        const sync = syncPinnedRuntimeLaunchers({ baseDir, version }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.Environment, { PATH: path.dirname(discovered) }),
          Effect.provideService(
            FileSystem.FileSystem,
            renameHookedFs(fs, renames, (from, to) =>
              to === blocked ? renameRefused(from) : Effect.void,
            ),
          ),
        );
        yield* sync;
        const targetOf = (launcher: string) =>
          platform === "win32"
            ? fs
                .readFileString(launcher)
                .pipe(Effect.map((contents) => /^"([^"]+)"/m.exec(contents)?.[1]))
            : script
              ? readPosixLauncherTarget(launcher)
              : fs.readLink(launcher);
        assert.equal(yield* targetOf(blocked), old.entryPath);
        assert.equal(yield* targetOf(registered), current.entryPath);
        assert.equal(yield* targetOf(discovered), current.entryPath);
        assert.equal(yield* targetOf(foreignLauncher), foreign.entryPath);
        assert.equal(yield* fs.readFileString(copy), "a standalone executable");
        assert.deepEqual(yield* fs.readDirectory(path.dirname(blocked)), [name]);
        assert.include(yield* fs.readFileString(registry), discovered);
        renames.length = 0;
        yield* sync;
        assert.deepEqual(
          renames.map(([, to]) => to),
          [blocked],
        );
      }),
  );
});

// NTFS reports no exec bits, and these lookups pass over files without them.
const posixHost = HostProcess.Platform.defaultValue() !== "win32";

it.layer(NodeServices.layer)("launcher lookup on PATH", (it) => {
  it.effect.skipIf(!posixHost)(
    "resolves an empty entry of a nonempty PATH against the working directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launcher-path-" });
        const launcher = path.join(root, "t3");
        yield* fs.writeFileString(launcher, "", { mode: 0o755 });
        const missing = path.join(root, "missing");
        const lookup = (platform: NodeJS.Platform, searchPath: string) =>
          resolveLauncherPath.pipe(
            Effect.provideService(HostProcess.InvokedAs, "t3"),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Environment, { PATH: searchPath }),
            Effect.provideService(HostProcess.WorkingDirectory, root),
          );

        assert.equal(yield* lookup("linux", `:${missing}`), launcher);
        assert.equal(yield* lookup("linux", `${missing}:`), launcher);
        assert.equal(yield* lookup("linux", `${missing}::${missing}`), launcher);
        // An empty PATH searches nothing, and Windows has no such rule.
        assert.isUndefined(yield* lookup("linux", ""));
        assert.isUndefined(yield* lookup("win32", `;${missing}`));
      }),
  );

  it.effect.skipIf(!posixHost)("finds a launcher script through an empty PATH entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launcher-path-" });
      const versionsDir = path.join(root, ".t3", "runtime", "versions");
      const executable = path.join(versionsDir, "1.0.0", "t3");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, "t3"), posixLauncherScript(executable), {
        mode: 0o755,
      });
      const script = yield* fs.realPath(path.join(bin, "t3"));
      const missing = path.join(root, "missing");
      const lookup = (searchPath: string) =>
        findPosixLauncher({ launchedAs: executable, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: searchPath,
            T3CODE_INSTALL_BIN_DIR: missing,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, bin),
        );

      assert.equal(yield* lookup(`:${missing}`), script);
      assert.equal(yield* lookup(`${missing}:`), script);
      // An empty PATH searches nothing, not even the working directory.
      assert.isUndefined(yield* lookup(""));
    }),
  );
});
