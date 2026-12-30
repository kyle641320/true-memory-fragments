/** Install entry. This build cannot opt in even with the next build's config. */
import { packagedPlugin } from "./index.ts";
export const rolloutBuild = "prepare-only";
export default packagedPlugin(rolloutBuild);
