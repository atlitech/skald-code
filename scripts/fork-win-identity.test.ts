// oxlint-disable effecttsgo/node-builtin-import -- Hashes stand-in installer bytes in tests.
import * as NodeCrypto from "node:crypto";
import { createPackageWithOptions } from "@electron/asar";
import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  checkWinIdentity,
  checkWinUpdateArtifacts,
  PE_MACHINE_ARM64,
  PE_MACHINE_X64,
  readPeMachine,
} from "./fork-win-identity.ts";

const version = "0.0.46-atli.1";

const makePeBinary = (machine: number): Uint8Array => {
  const bytes = new Uint8Array(0x90);
  bytes[0] = 0x4d;
  bytes[1] = 0x5a;
  const view = new DataView(bytes.buffer);
  const peOffset = 0x80;
  view.setUint32(0x3c, peOffset, true);
  bytes.set([0x50, 0x45, 0x00, 0x00], peOffset);
  view.setUint16(peOffset + 4, machine, true);
  return bytes;
};

const makeUnpackedFixture = Effect.fn("test.makeUnpackedWinFixture")(function* (input: {
  readonly appMachine?: number;
  readonly monitorMachine?: number;
  readonly packageVersion?: string;
  readonly executableName?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fork-win-identity-" });
  const unpackedDir = path.join(root, "win-arm64-unpacked");
  const resourcesDir = path.join(unpackedDir, "resources");
  const monitorDir = path.join(resourcesDir, "resource-monitor");
  yield* fs.makeDirectory(monitorDir, { recursive: true });
  yield* fs.writeFile(
    path.join(unpackedDir, input.executableName ?? "Skald Code.exe"),
    makePeBinary(input.appMachine ?? PE_MACHINE_ARM64),
  );
  yield* fs.writeFile(
    path.join(monitorDir, "t3-resource-monitor.exe"),
    makePeBinary(input.monitorMachine ?? PE_MACHINE_ARM64),
  );
  const asarSource = path.join(root, "asar-source");
  yield* fs.makeDirectory(asarSource, { recursive: true });
  yield* fs.writeFileString(
    path.join(asarSource, "package.json"),
    JSON.stringify({ name: "t3code", version: input.packageVersion ?? version }),
  );
  yield* Effect.promise(() =>
    createPackageWithOptions(asarSource, path.join(resourcesDir, "app.asar"), {}),
  );
  return unpackedDir;
});

it("reads the PE COFF machine header", () => {
  assert.strictEqual(readPeMachine(makePeBinary(PE_MACHINE_ARM64)), PE_MACHINE_ARM64);
  assert.strictEqual(readPeMachine(makePeBinary(PE_MACHINE_X64)), PE_MACHINE_X64);
  assert.isUndefined(readPeMachine(new Uint8Array([0x7f, 0x45, 0x4c, 0x46])));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCryptoServices.layer))(
  "fork Windows arm64 identity",
  (it) => {
    it.effect("accepts a matching arm64 unpacked app", () =>
      Effect.gen(function* () {
        const unpackedDir = yield* makeUnpackedFixture({});
        assert.deepStrictEqual(yield* checkWinIdentity({ unpackedDir, version }), {
          appId: "tech.atli.skaldcode",
          executable: "Skald Code.exe",
          arch: "arm64",
          version,
        });
      }).pipe(Effect.scoped),
    );

    it.effect("refuses wrong architecture, executable name, or app.asar version", () =>
      Effect.gen(function* () {
        for (const bad of [
          { appMachine: PE_MACHINE_X64 },
          { monitorMachine: PE_MACHINE_X64 },
          { executableName: "T3 Code.exe" },
          { packageVersion: "0.0.46-atli.2" },
        ]) {
          const unpackedDir = yield* makeUnpackedFixture(bad);
          const error = yield* Effect.flip(checkWinIdentity({ unpackedDir, version }));
          assert.strictEqual(error._tag, "WinIdentityError", JSON.stringify(bad));
          if (error._tag === "WinIdentityError") {
            assert.strictEqual(error.problems.length, 1, error.message);
          }
        }
      }).pipe(Effect.scoped),
    );

    it.effect("validates the fork Windows update feed and installer bytes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const releaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "fork-win-ota-" });
        const installer = `T3-Code-${version}-arm64.exe`;
        const bytes = "nsis installer payload";
        yield* fs.writeFileString(path.join(releaseDir, installer), bytes);
        yield* fs.writeFileString(path.join(releaseDir, `${installer}.blockmap`), "blockmap");
        const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
        const manifest = { version, files: [{ url: installer, sha512, size: bytes.length }] };
        const writeManifest = (value: unknown) =>
          fs.writeFileString(path.join(releaseDir, "atli.yml"), JSON.stringify(value));
        const appUpdateYml = "provider: github\nowner: atlitech\nrepo: skald-code\nchannel: atli\n";
        yield* writeManifest(manifest);
        yield* checkWinUpdateArtifacts({ appUpdateYml, releaseDir, version });

        const wrongFeed = yield* Effect.flip(
          checkWinUpdateArtifacts({
            appUpdateYml: appUpdateYml.replace("atlitech", "pingdotgg"),
            releaseDir,
            version,
          }),
        );
        assert.equal(wrongFeed._tag, "SchemaError");

        for (const invalid of [
          { ...manifest, version: "1.0.0" },
          { ...manifest, files: [{ ...manifest.files[0], url: `T3-Code-${version}-x64.exe` }] },
          { ...manifest, files: [{ ...manifest.files[0], size: 1 }] },
          { ...manifest, files: [{ ...manifest.files[0], sha512: "wrong" }] },
        ]) {
          yield* writeManifest(invalid);
          const error = yield* Effect.flip(
            checkWinUpdateArtifacts({ appUpdateYml, releaseDir, version }),
          );
          assert.equal(error._tag, "WinIdentityError");
        }
      }).pipe(Effect.scoped),
    );
  },
);
