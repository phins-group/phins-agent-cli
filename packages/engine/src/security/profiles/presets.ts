import type { PermissionProfile as Profile } from "../../contracts/security/profile"

const defaults = {
  limits: { maxModelCalls: 100, maxEstimatedTokens: 1_000_000, maxActiveSeconds: 1800,
    maxElapsedSeconds: 86400, maxProcessSeconds: 300 },
  approval: { onRequired: "suspend-job" as const, requestTimeoutSeconds: 86400 },
}
const execution = { sandbox: "required", processNetwork: "deny", environment: "minimal" } as const
export const presets: readonly Profile.Document[] = [{
  schemaVersion: 1, id: "builtin.inspect", revision: 1,
  name: "Inspect workspace", description: "Read project files without modifying the workspace or running commands.",
  permissions: { unmatched: "request-approval", rules: [
    { id: "workspace-read", type: "filesystem", effect: "allow", root: "workspace", paths: ["**"], access: ["read"] },
  ] }, execution, defaults,
}, {
  schemaVersion: 1, id: "builtin.code-local", revision: 1,
  name: "Code and test locally", description: "Modify workspace files and run pnpm test/build inside a required sandbox.",
  permissions: { unmatched: "request-approval", rules: [
    { id: "workspace-files", type: "filesystem", effect: "allow", root: "workspace", paths: ["**"], access: ["read", "write"] },
    { id: "temporary-files", type: "filesystem", effect: "allow", root: "scratch", paths: ["**"], access: ["read", "write"] },
    { id: "tests", type: "process", effect: "allow", command: { program: "pnpm", args: ["test"], cwd: "workspace" } },
    { id: "build", type: "process", effect: "allow", command: { program: "pnpm", args: ["build"], cwd: "workspace" } },
  ] }, execution, defaults,
}]
