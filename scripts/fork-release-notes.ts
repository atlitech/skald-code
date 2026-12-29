#!/usr/bin/env node

// Derives release notes from the manifest; Mac and Android must remain runtime-unverified.
// See docs/operations/fork-server.md#verification-scope.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  decodeReleaseManifestJson,
  MANIFEST_FILE,
  type ReleaseManifest,
  type VerificationScopeEntry,
} from "./fork-release-manifest.ts";
import { validateMobileIntent } from "./lib/fork-mobile-release-model.ts";

export class ReleaseNotesError extends Schema.TaggedError<ReleaseNotesError>()(
  "ReleaseNotesError",
  { cause: Schema.optionalKey(Schema.Defect()), detail: Schema.String },
) {
  override get message(): string {
    return `Cannot write the release notes: ${this.detail}`;
  }
}

// Each platform a release carries, in the order the notes list them.
const PLATFORMS = [
  { platform: "linux", arch: "x64", label: "Linux x64 server", runtimeVerified: true },
  { platform: "darwin", arch: "arm64", label: "Mac arm64 desktop app", runtimeVerified: false },
  {
    platform: "win32",
    arch: "arm64",
    label: "Windows arm64 desktop app",
    runtimeVerified: false,
  },
  {
    platform: "android",
    arch: "arm64-v8a",
    label: "Android arm64-v8a APK",
    runtimeVerified: false,
  },
] as const;

const checkNames = (entry: VerificationScopeEntry): string =>
  entry.checks.map((check) => `${check.job} "${check.step}"`).join(" and ");

/** The notes for `manifest`: one line per platform, stating its scope. */
export const buildReleaseNotes = Effect.fn("buildReleaseNotes")(function* (
  manifest: ReleaseManifest,
) {
  const refuse = (detail: string) => Effect.fail(new ReleaseNotesError({ detail }));
  const { decision, entries } = manifest.verificationScope;
  if (manifest.mobile) {
    const mismatch = validateMobileIntent(manifest.mobile, manifest);
    if (mismatch) return yield* refuse(mismatch);
  }
  for (const entry of entries) {
    if (!PLATFORMS.some((p) => p.platform === entry.platform && p.arch === entry.arch)) {
      return yield* refuse(`${entry.platform} ${entry.arch} is not a fork release platform.`);
    }
  }
  const lines: Array<string> = [];
  for (const platform of PLATFORMS) {
    if (platform.platform === "android" && manifest.mobile?.android.mode === "ota") {
      const baseline = manifest.mobile.android.baseline!;
      const artifact = baseline.artifact!;
      lines.push(
        `- ${platform.label}: [${artifact.file}](${artifact.url}) from ${baseline.releaseTag}, built from ${baseline.sourceSha} (sha256 \`${artifact.sha256}\`). This release reuses the original compatible APK; it did not build or run it. A fresh install starts with its older embedded JavaScript and needs network access to receive the OTA.`,
      );
      continue;
    }
    const matching = entries.filter(
      (entry) => entry.platform === platform.platform && entry.arch === platform.arch,
    );
    if (matching.length !== 1) {
      return yield* refuse(`the manifest needs exactly one ${platform.label} scope entry.`);
    }
    const entry = matching[0]!;
    const claimsRuntime = entry.runtimeVerified || entry.status === "runtime-verified";
    if (platform.runtimeVerified) {
      if (!claimsRuntime || entry.admission === undefined) {
        return yield* refuse(`the ${platform.label} is not runtime-verified by an admission.`);
      }
      lines.push(
        `- ${platform.label}, \`${entry.file}\`: runtime-verified. ${entry.admission.record} admitted this archive (version ${entry.admission.version}, sha256 \`${entry.admission.archiveSha256}\`) after it upgraded over the prior release's data and ran; checked by ${checkNames(entry)}.`,
      );
      continue;
    }
    if (claimsRuntime) {
      return yield* refuse(
        `the ${platform.label} is marked runtime-verified, but the owner decision of ${decision.date} leaves it build-checked.`,
      );
    }
    const line = `- ${platform.label}, \`${entry.file}\`: build-checked but runtime-unverified. Checked by ${checkNames(entry)}; never run by the release.`;
    // The step names come from the manifest; none may smuggle the claim in.
    if (/runtime-verified/i.test(line)) {
      return yield* refuse(`the ${platform.label} line would say runtime-verified.`);
    }
    lines.push(line);
  }
  return [
    `T3 Code ${manifest.version}, the atli fork, built from commit ${manifest.commit}.`,
    "",
    `Verification scope, as ${MANIFEST_FILE}'s verificationScope records it:`,
    "",
    ...lines,
    "",
    manifest.mobile?.android.mode === "ota"
      ? `Mac and Windows are build-checked but runtime-unverified. The Android baseline retains its original release's verification scope. See ${decision.runbook}.`
      : `Mac, Windows, and Android are build-checked but runtime-unverified by the ${decision.by} decision of ${decision.date}: ${decision.text} See ${decision.runbook}.`,
    "",
    ...(manifest.mobile
      ? [
          `Mobile delivery intent: Android ${manifest.mobile.android.mode}, iOS ${manifest.mobile.ios.mode}, channel \`${manifest.mobile.channel}\`. Delivery runs after this release is published; this manifest does not claim delivery succeeded. See GitHub deployments and EAS history for update IDs and current delivery status.`,
          "",
        ]
      : []),
    "Install them with docs/operations/fork-server.md.",
    "",
  ].join("\n");
});

export const writeReleaseNotes = Effect.fn("writeReleaseNotes")(function* (options: {
  readonly manifest: string;
  readonly out: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const manifest = yield* fs.readFileString(options.manifest).pipe(
    Effect.mapError(
      (cause) => new ReleaseNotesError({ cause, detail: `cannot read ${options.manifest}.` }),
    ),
    Effect.flatMap((text) =>
      decodeReleaseManifestJson(text).pipe(
        Effect.mapError(
          (error) =>
            new ReleaseNotesError({
              detail: `${options.manifest} is not a release manifest: ${error.message}`,
            }),
        ),
      ),
    ),
  );
  const notes = yield* buildReleaseNotes(manifest);
  yield* fs.writeFileString(options.out, notes);
  yield* Effect.log(notes.trimEnd());
});

const command = Command.make(
  "fork-release-notes",
  {
    manifest: Flag.String("manifest").pipe(Flag.withDescription("The release's manifest.json.")),
    out: Flag.String("out").pipe(Flag.withDescription("File to write the notes to.")),
  },
  (options) => writeReleaseNotes(options),
).pipe(Command.withDescription("Write a fork release's notes from its manifest.json."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
