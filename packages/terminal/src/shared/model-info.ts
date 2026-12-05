import type { Provider } from "@phins/engine/transport/client/create"
import type { SelectedModel } from "./provider-setup"
import preset from "../../../../configs/nebius.example.json"

export type ModelChoice = {
  value: SelectedModel
  title: string
  providerName: string
  supportsTools?: boolean
  favorite?: boolean
  recommended?: boolean
}

// The preset config lists the models PHINs recommends on Nebius, its default first.
const recommendedIDs = Object.keys(preset.providers.nebius.models)
const presetModel = parseModelReference(preset.model)

/** 0: recommended Nebius models, 1: other Nebius models, 2: other providers. */
export function modelPriority(value: SelectedModel) {
  if (value.providerID !== "nebius") return 2
  return recommendedIDs.includes(value.modelID) ? 0 : 1
}

/** The preset default when offered with tools, otherwise the first recommended model in preset order. */
export function recommendedModel(choices: readonly ModelChoice[]) {
  const candidates = choices.filter((item) => modelPriority(item.value) === 0 && item.supportsTools === true)
    .sort((a, b) => recommendedIDs.indexOf(a.value.modelID) - recommendedIDs.indexOf(b.value.modelID))
  return candidates.find((item) => item.value.modelID === presetModel.modelID) ?? candidates[0]
}

export function parseModelReference(value: string) {
  const [providerID, ...modelID] = value.split("/")
  return { providerID, modelID: modelID.join("/") }
}

export function indexProviders(list: Provider[] | undefined) {
  return new Map((list ?? []).map((item) => [item.id, item] as const))
}

export function findModel(
  list: Provider[] | ReadonlyMap<string, Provider> | undefined,
  providerID: string,
  modelID: string,
) {
  const provider =
    list instanceof Map
      ? list.get(providerID)
      : Array.isArray(list)
        ? list.find((item) => item.id === providerID)
        : undefined
  return provider?.models[modelID]
}
