/**
 * Adds or removes one explicit ACE on a single directory without touching its subtree. icacls and the
 * SetNamedSecurityInfo family re-propagate inheritance to every descendant, which takes minutes on a user profile;
 * SetFileSecurityW writes only the object's own descriptor. Windows only.
 */
import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi"

const DACL = 4, SDDL_REVISION = 1

let api: ReturnType<typeof load> | undefined
function load() {
  const advapi = dlopen("advapi32.dll", {
    GetFileSecurityW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    SetFileSecurityW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    ConvertSecurityDescriptorToStringSecurityDescriptorW:
      { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW:
      { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  })
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr } })
  return { ...advapi.symbols, ...kernel.symbols }
}
const wide = (value: string) => Buffer.from(value + "\0", "utf16le")

function read(target: string) {
  const fn = api ??= load(), name = wide(target), needed = new Uint32Array(1)
  fn.GetFileSecurityW(ptr(name), DACL, null, 0, ptr(needed))
  const descriptor = new Uint8Array(needed[0]! || 1)
  if (!fn.GetFileSecurityW(ptr(name), DACL, ptr(descriptor), descriptor.byteLength, ptr(needed)))
    throw new Error(`Cannot read the access list of ${target}`)
  const out = new BigUint64Array(1), length = new Uint32Array(1)
  if (!fn.ConvertSecurityDescriptorToStringSecurityDescriptorW(ptr(descriptor), SDDL_REVISION, DACL, ptr(out), ptr(length)))
    throw new Error(`Cannot format the access list of ${target}`)
  const text = Buffer.from(toArrayBuffer(Number(out[0]) as Pointer, 0, length[0]! * 2)).toString("utf16le").replace(/\0+$/, "")
  fn.LocalFree(Number(out[0]) as Pointer)
  return text
}

function write(target: string, sddl: string) {
  const fn = api ??= load(), out = new BigUint64Array(1)
  if (!fn.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide(sddl)), SDDL_REVISION, ptr(out), null))
    throw new Error(`Cannot build the access list of ${target}`)
  try {
    if (!fn.SetFileSecurityW(ptr(wide(target)), DACL, Number(out[0]) as Pointer))
      throw new Error(`Cannot change the access list of ${target}`)
  } finally { fn.LocalFree(Number(out[0]) as Pointer) }
}

/** Explicit ACEs go before inherited ones, as Windows orders them. */
export function addAce(target: string, ace: string) {
  const sddl = read(target), start = sddl.indexOf("(")
  const head = start < 0 ? sddl : sddl.slice(0, start), aces: string[] = sddl.match(/\([^)]*\)/g) ?? []
  if (aces.includes(ace)) return
  const inherited = aces.findIndex((entry) => entry.split(";")[1]!.includes("ID"))
  aces.splice(inherited < 0 ? aces.length : inherited, 0, ace)
  write(target, head + aces.join(""))
}

export function removeAce(target: string, ace: string) {
  const sddl = read(target), next = sddl.replace(ace, "")
  if (next !== sddl) write(target, next)
}
