export interface MutationPlan {
  expected: Map<string,string>;
  summary?: {added:string[]; modified:string[]; deleted:string[]};
  changed?: Set<string>;
  created?: boolean;
  editCount?: number;
}
export function mutationPlan(tool:string, params:Record<string,unknown>, root:string, cwd:string, file:string): MutationPlan;
export function matchesPostimages(root:string, expected:Map<string,string>): boolean;
export function patchTargets(params: Record<string,unknown>): string[];
export function projectedDraft(tool:string, params:Record<string,unknown>, root:string, cwd:string, file:string): string | undefined;
export function projectedContent(tool:string, params:Record<string,unknown>, root:string, cwd:string, file:string): string | null;
