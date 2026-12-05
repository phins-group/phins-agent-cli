import { expect, test } from "bun:test"
import { Schema } from "effect"
import path from "path"
import { ConfigProvider } from "../src/settings/providers"

const catalog = await Bun.file(path.resolve(import.meta.dir, "../../../configs/providers.json")).json()

test("configs/providers.json holds valid PHINs provider blocks on supported protocols", () => {
  const ids = Object.keys(catalog.providers)
  expect(Object.keys(catalog.support).sort()).toEqual([...ids].sort())
  for (const id of ids) {
    const provider = Schema.decodeUnknownSync(ConfigProvider.Info)(catalog.providers[id])
    const api = provider.api
    expect(api?.url).toBeString()
    expect(api?.type === "aisdk"
      ? api.package === "@ai-sdk/openai-compatible"
      : api?.settings.protocol === "openai-responses" || api?.settings.protocol === "anthropic-messages").toBe(true)
    // Every model carries a price so the run cost cap can estimate spending.
    for (const model of Object.values(provider.models ?? {})) {
      expect(model.cost).toBeDefined()
      expect(model.capabilities?.tools).toBe(true)
    }
  }
})
