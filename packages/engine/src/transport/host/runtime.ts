export * as ServerRuntime from "./runtime"

import { Layer } from "effect"
import { Database } from "../../storage/database"
import { ServiceGraph } from "../../runtime/effect/service-graph"
import { EventBus } from "../../runtime/events/bus"
import { SessionRuntimeLocal } from "../../sessions/runtime"
import { JobWorker } from "../../jobs/worker"
import { JobAdmission } from "../../jobs/admission"
import { Routines } from "../../jobs/routines"
import { jobLocationServicesNode } from "../../runtime/services"

/**
 * Standalone server graph with root Event/Database services kept in output.
 *
 * SessionRuntimeLocal.defaultLayer is intentionally closed for standalone
 * consumers. HTTP handlers also consume EventBus and Database directly, so the
 * server graph must expose the exact nodes that SessionManager and its projectors
 * captured instead of installing a second pair outside that closed layer.
 */
const jobWorker = ServiceGraph.node(JobWorker.layer, [SessionRuntimeLocal.graph, Database.node, EventBus.node, jobLocationServicesNode])
export const graph = ServiceGraph.group([
  Database.node,
  EventBus.node,
  SessionRuntimeLocal.graph,
  jobWorker,
  ServiceGraph.node(Routines.layer.pipe(Layer.provide(JobAdmission.defaultLayer)), [jobWorker, Database.node, jobLocationServicesNode]),
])

export const layer = ServiceGraph.build(graph)
