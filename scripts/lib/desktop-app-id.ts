// The fork desktop app's identity on macOS and Windows: electron-builder's
// appId (bundle identifier on macOS, AUMID/NSIS identity on Windows) and
// display name. The bundle ID matches the iOS app's, and the fork release
// checks the built Mac and Windows apps against these values.
export const DESKTOP_APP_ID = "tech.atli.skaldcode";
export const DESKTOP_PRODUCT_NAME = "Skald Code";
