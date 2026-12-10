import { readFileSync } from "node:fs";

// The product name lives here and in package.json ("name" and "bin") only.
export const APP_NAME = "mrgn";
/** Read from package.json, so it always says which build is running. */
export const APP_VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
