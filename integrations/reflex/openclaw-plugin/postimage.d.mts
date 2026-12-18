export function patchTargets(params: Record<string,unknown>): string[];
export function projectedDraft(tool:string, params:Record<string,unknown>, root:string, cwd:string, file:string): string | undefined;
export function projectedContent(tool:string, params:Record<string,unknown>, root:string, cwd:string, file:string): string | null;
