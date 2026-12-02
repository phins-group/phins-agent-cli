import { onCleanup, onMount } from "solid-js"
import { jobManagement } from "../transport/jobs"
import type { ManagementRequest } from "../transport/management"

/** Notices stay unread until explicitly acknowledged through the inbox. */
export function createJobNotifications(request: ManagementRequest, notify: (message: string) => void) {
  const api = jobManagement(request), seen = new Set<string>()
  let disposed = false, loading = false
  const refresh = async () => {
    if (disposed || loading) return
    loading = true
    try {
      const rows = await api.inbox()
      if (disposed) return
      for (const row of rows) {
        if (seen.has(row.digest)) continue
        seen.add(row.digest)
        notify(`Background job: ${row.status}${row.pendingApprovals ? ` · ${row.pendingApprovals} approvals` : ""}. Open /jobs → inbox.`)
      }
    } catch { /* A disconnected client retains its durable inbox for the next attachment. */ }
    finally { loading = false }
  }
  onMount(() => { void refresh() })
  const timer = setInterval(() => { void refresh() }, 2000)
  onCleanup(() => { disposed = true; clearInterval(timer) })
}
