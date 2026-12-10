# T3 Code Mobile

> [!NOTE]
> To install the released app from the App Store or Google Play, see [Mobile app](../../docs/user/install.md#mobile-app). This guide covers building it from source.

## Quickstart

> [!NOTE]
> Uses native modules so using Expo Go is not supported. You need to use the Expo Dev Client.

This app has three variants:

- `development`: Expo dev client, installable side-by-side as `T3 Code Dev`
- `preview`: persistent internal preview build, installable side-by-side as `T3 Code Preview`
- `production`: store/release build as `T3 Code`

Run commands from `apps/mobile`.

T3 Connect is optional and disabled in a fresh clone. Public configuration belongs in the
repository-root `.env` or `.env.local`, not an `apps/mobile/.env` file. See
[`../../.env.example`](../../.env.example).

## Development

For simulator, emulator, or Android phone development, boot or connect a device, then install the
native client that matches this checkout before starting Metro:

```bash
vp run mobile:install ios [simulator-udid]
# Or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

The device argument can be omitted when exactly one device is booted or connected. The helper
compares this checkout's Expo fingerprint and the installed binary with its last install record,
and reuses a matching client. Otherwise it installs the build for that fingerprint from
`~/.cache/t3code/native-clients/artifacts`, then the shared task cache, and builds only when
neither has it. A build runs in the `Mobile Dev Client` workflow (Blacksmith runners with warm
Gradle and ccache state, and a macOS runner for iOS) when `gh` may dispatch workflows on
`pingdotgg/t3code` and HEAD is pushed; the helper waits for the client in the shared cache.
Otherwise, or when HEAD lacks your native edits or `T3_NATIVE_CLIENT_BUILD=local` is set, it builds
on this machine. Main's client is built there on every native change, so most checkouts hit. One
iOS simulator build serves every iPhone and iPad simulator, and one APK per ABI (x86_64 or
arm64-v8a) serves every emulator and phone of that ABI. Build output goes to the log file it prints
(`T3_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when your task-cache login
(`bash infra/task-cache/install.sh`) can write. `T3_NATIVE_CLIENT_CACHE=read` skips the upload and
`off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

A machine that must never build native clients (one short on memory, or shared with other work)
can make this helper remote-only: create an empty `~/.config/t3-task-cache/remote-only` file, or set
`T3_NATIVE_CLIENT_BUILD=remote`. The file wins over `T3_NATIVE_CLIENT_BUILD=local`, and a file the
helper cannot check counts as present. It still uses installed clients, local and shared cache hits,
and Blacksmith builds (which need the task-cache login and a `gh` that may dispatch the workflow).
When those miss, it fails with the next steps instead of building here or on EAS. Running
`vp run android:dev`, `expo run`, or `./gradlew` directly is not affected.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator, instead of a local device: `vp run mobile:install android --session pool-1
--metro http://<this-machine>:8081`. Android defaults to x86_64. Use `--abi arm64-v8a` for ARM.
With a `ci-reader` login, the session host can download the client directly from the shared cache.
If that login is missing or the download fails, the helper resolves the client as for a local
install and sends it to the device. The writer token stays on the caller's machine.
Use `--prepare` to resolve the client before starting a device lease.

For a read-only decision, run `node ../../scripts/mobile-native-client.ts check <ios|android>
[device]`: exit 0 means compatible, 2 means an install is needed, and 1 means an operational error.
An externally installed client is unverified until the helper installs it once.

Start Metro for an already verified dev client:

```bash
vp run dev:client
```

Metro keeps its transform cache between ordinary starts. If the cache itself is causing stale or
invalid output, clear it for one development-client start:

```bash
vp run dev:client:reset
```

Run that reset once after installing or changing the Uniwind dependency patch. Cached transforms
can otherwise reference its previous pnpm package path. Ordinary Metro starts still keep the cache.

Component edits use Fast Refresh. See [mobile development lifecycle](../../docs/internals/13_mobile-development.md)
before changing runtime ownership or refresh behavior.

Build and run the local iOS dev client:

```bash
vp run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

Build and install a self-contained Release app that does not need Metro:

```bash
vp run ios:release
```

Build and run the local iOS preview app:

```bash
vp run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
vp run config:dev
vp run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint for Swift plus ktlint and detekt for Kotlin. Missing native tools are reported as warnings and skipped locally. CI installs the default toolset from `apps/mobile/Brewfile` before running the native checks.

## Install a personal build on your iPhone

You need a Mac with full Xcode and its iOS SDK installed, CocoaPods (`brew install cocoapods`),
the repository's Node version and Vite+, and an iPhone running iOS 18 or newer. A free Apple
account works; no Expo account or paid Apple Developer membership is required.

1. Clone the repository and run `vp i` from its root.
2. Open Xcode once to finish installing its components. In **Xcode > Settings > Accounts**, add
   your Apple account. Select your Personal Team, open **Manage Certificates**, and create an
   **Apple Development** certificate if you do not have one.
3. Connect and unlock your iPhone by USB. Accept the trust prompts on both devices. Enable
   **Settings > Privacy & Security > Developer Mode** on the iPhone and restart it if requested.
4. From the repository root, run:

   ```bash
   vp run ios:personal --bundle-id com.yourname.t3code
   ```

Choose your own unique identifier, then choose your physical iPhone and Personal Team when
prompted. With several devices, pass `--device "Your iPhone"` or its UDID. If iOS requests trust
for the developer, enable it under **Settings > General > VPN & Device Management**.

To prepare the native workspace before connecting a phone, add `--prepare-only`. It generates
the project and installs Pods without requiring a signing certificate or device. The command
regenerates `apps/mobile/ios`; put persistent native changes in Expo config/plugins. If signing
needs manual attention, open the generated `.xcworkspace` in Xcode, choose your Personal Team
under Signing & Capabilities, select the phone, and set the scheme's Run configuration to Release.

The installed **T3 Code Personal** app includes its JavaScript and works without Metro. It still
needs a running T3 server: pair it using the server's connection URL or QR code over your LAN or
Tailscale. `localhost` on the phone refers to the phone, not your Mac. T3 Connect is optional and
requires separate configuration; it is not required for direct connections.

Free Personal Team builds omit push notifications, widgets/Live Activities, the incoming share extension,
and native Sign in with Apple. They use a separate app identity and do not receive official OTA
updates. Install source updates by pulling the repository, running `vp i`, and rerunning the command.

Free Personal Team provisioning expires after **seven days**. Rerun the install command with the
**same bundle identifier and Apple team**, without deleting the app, to renew it and preserve local
settings. Keep the identifier in the root's gitignored `.env.local` if you prefer a shorter command:

```dotenv
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.yourname.t3code
```

Then use `vp run ios:personal` for subsequent installs. If Apple reports the identifier is unavailable,
choose another identifier for the first installation. See [Apple's Personal Team limits](https://developer.apple.com/help/account/basics/about-your-developer-account/).

## EAS Builds

Personal, preview and production variants use Expo fingerprinting so OTA updates only reach binaries with matching native dependencies, config plugins, and patches. CI uses the `preview:dev` profile to reuse a compatible native build when possible.

The personal Skald Code variant uses the `personal` EAS profile, managed credentials, remote
native build counters, and the `production` EAS environment. It receives updates from
`@atlitech/skald-code` on `personal-production`, only after a manual fork release is published.
An OTA-only Android release links the original compatible APK. Native build numbers are
independent of the fork release version. Free Personal Team builds remain offline from Expo Updates.

`personal-pilot` uses the isolated `personal-pilot` channel and `preview` EAS environment. Both
profiles pin the repository's Node/pnpm toolchain. Cloud workers receive EAS environment values;
GitHub process variables and root `.env` files are not forwarded. Configure the public Clerk,
relay, and optional Google OAuth values in EAS before building or publishing updates. These
values must be readable by fingerprinting and OTA jobs as well as remote builders.

For a local production worker, use `APP_VARIANT=personal pnpm dlx eas-cli@27.5.0 build
--profile personal --platform android --local` (or `ios`) from this directory. This still
requires EAS connectivity and uses the same signing credentials and counters. The direct
`ios:personal` installer supports a separate free Personal Team identity only; production
IPAs follow the verified TestFlight submission path.
See [publishing personal mobile updates](../../docs/operations/fork-server.md#personal-mobile-ota-updates).

The development variant uses `appVersion` to avoid recalculating the native fingerprint for each Metro launch manifest. `MOBILE_VERSION_POLICY` can override the upstream variants; personal distribution always uses fingerprinting. If you distribute a custom Release build with the development identity and publish OTA updates to it, set `MOBILE_VERSION_POLICY=fingerprint` for both its build and updates. Changing the runtime policy requires a native rebuild for OTA matching; an existing dev client can still load local Metro bundles.

For preview or production EAS environments, set `T3CODE_CLERK_PUBLISHABLE_KEY`,
`T3CODE_CLERK_JWT_TEMPLATE`, and `T3CODE_RELAY_URL`
as EAS environment variables. Expo config maps the canonical values into the mobile build.

Create a PR preview dev-client build manually:

```bash
vp run eas:ios:preview:dev
```

Create a cloud dev-client build:

```bash
vp run eas:ios:dev
```

Create a persistent preview build:

```bash
vp run eas:ios:preview
```

Android equivalents:

```bash
vp run eas:android:dev
vp run eas:android:preview:dev
vp run eas:android:preview
```
