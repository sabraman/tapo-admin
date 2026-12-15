import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
if (env.ELECTROBUN_OS === "macos" && env.ELECTROBUN_BUILD_ENV === "stable") {
  // postBuild prepares the updater payload, postWrap prepares the DMG installer.
  const bundlePath = env.ELECTROBUN_WRAPPER_BUNDLE_PATH ||
    join(env.ELECTROBUN_BUILD_DIR!, `${env.ELECTROBUN_APP_NAME}.app`);
  const plist = join(bundlePath, "Contents", "Info.plist");
  execFileSync("plutil", [
    "-replace", "NSMicrophoneUsageDescription", "-string",
    "Tapo Admin uses your microphone for two-way audio talkback to Tapo cameras.", plist,
  ]);

  const ffmpeg = join(bundlePath, "Contents", "Resources", "app", "bin", "ffmpeg");
  if (existsSync(ffmpeg)) {
    chmodSync(ffmpeg, 0o755);
    const identity = env.ELECTROBUN_DEVELOPER_ID;
    if (identity && identity !== "-") {
      execFileSync("codesign", ["--force", "--options", "runtime", "--timestamp", "--sign", identity, ffmpeg]);
    }
  }
}
