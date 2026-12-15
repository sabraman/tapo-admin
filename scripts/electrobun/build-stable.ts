import { $ } from "bun";

// Let Electrobun sign after finalizing version.json and before generating patches.
if (process.platform === "darwin" && !process.env.ELECTROBUN_DEVELOPER_ID) {
  process.env.ELECTROBUN_DEVELOPER_ID = "-";
}

await $`bunx electrobun build --env=stable`;
