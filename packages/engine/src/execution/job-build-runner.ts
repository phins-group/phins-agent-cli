/** Owned handshake/collection using the canonical process spawner. No process or mutation registry. */
import { Deferred, Duration, Effect, Fiber, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ProcessRunner } from "./process/runner"
import * as Tree from "./job-build-tree"
import * as Collector from "./job-output-collector"
import * as Sandbox from "./job-sandbox"
import type { Binding } from "../jobs/artifacts"

const io = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (error) => error instanceof Error ? error : new Error(String(error)) })
export function run(binding: Omit<Binding, "command">, program: string, args: readonly string[], timeout: number, captureBytes: number,
  revalidate: Effect.Effect<void>) {
  const work = Effect.scoped(Effect.gen(function* () {
    const config = binding.job.grant.definition.execution.buildTree
    if (!config) return yield* Effect.fail(new Error("Missing build selections"))
    const tree = yield* Effect.acquireRelease(io(() => Tree.prepare(binding, config.inputs, config.outputs)), (tree) => Effect.promise(tree.cleanup))
    const wrapped = yield* Effect.acquireRelease(io(() => Sandbox.wrapBuild({ grant: binding.job.grant, command: program, args,
      directory: tree.directory, mountArguments: tree.mountArguments })), (value) => Effect.sync(value.cleanup))
    const runner = yield* ProcessRunner.Service
    const control = yield* Deferred.make<Uint8Array>()
    const child = yield* runner.spawn(ChildProcess.make(wrapped.command, wrapped.args, {
      cwd: "/tmp", env: wrapped.env, extendEnv: false, shell: false, detached: true, forceKillAfter: Duration.seconds(1),
      stdin: Stream.fromEffect(Deferred.await(control)),
    }))
    const errors = yield* ProcessRunner.collectStream(child.stderr, captureBytes).pipe(Effect.forkChild)
    let metadata = ""
    yield* child.stdout.pipe(Stream.takeUntil((chunk) => {
      metadata += Buffer.from(chunk).toString("utf8")
      if (Buffer.byteLength(metadata) > 16 * 1024) throw new Error("Build bootstrap metadata exceeds limit")
      return metadata.includes("\n}")
    }), Stream.runDrain, Effect.timeoutOrElse({ duration: Duration.seconds(5),
      orElse: () => Effect.fail(new Error("Build bootstrap deadline reached")) }))
    const pid = yield* Effect.try({ try: () => JSON.parse(metadata)["child-pid"] as number, catch: () => new Error("Invalid build bootstrap metadata") })
    // The deferred belongs to the scoped canonical handle; scope cleanup kills/waits
    // for the namespace on timeout or interruption before releasing the retained fd.
    // Attachment only needs a settled liveness promise. The authoritative exit
    // below still propagates signal/transport failure and cannot mint a candidate.
    const exited = Effect.runPromise(child.exitCode).catch(() => 128)
    yield* io(() => tree.attach(pid, { pid: Number(child.pid), exited }))
    yield* revalidate
    yield* Deferred.succeed(control, new TextEncoder().encode("go"))
    const exitCode = yield* child.exitCode
    const output = yield* Fiber.join(errors)
    const token = yield* io(() => tree.settle())
    const candidate = yield* io(() => Collector.collect(token))
    return { exitCode, output: output.buffer.toString("utf8"), truncated: output.truncated, candidate }
  }))
  return work.pipe(Effect.timeoutOrElse({ duration: Duration.millis(Math.max(1, timeout)),
    orElse: () => Effect.fail(new Error("Build process deadline reached; output was not published")) }))
}
