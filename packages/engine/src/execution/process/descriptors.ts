/** Internal, invocation-scoped descriptors for trusted sandbox setup; never model input. */
import { Context } from "effect"

/** Array index 0 becomes child fd 3; "ignore" reserves a slot. The caller owns the source descriptors. */
export const Inherited = Context.Reference<readonly (number | "ignore")[]>("@phins/ProcessInheritedDescriptors", { defaultValue: () => [] })
