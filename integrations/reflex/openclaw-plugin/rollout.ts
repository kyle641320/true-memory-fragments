/** Install entry. Repositories opt in independently; omitted means prepare. */
import { packagedPlugin } from "./index.ts";
export const rolloutBuild = "opt-in";
export default packagedPlugin(rolloutBuild);
