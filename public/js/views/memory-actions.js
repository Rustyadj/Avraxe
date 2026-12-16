/** Memory writes shared by the graph, the Memory view and the command palette. */
import { localToIso } from "../core/format.js";
import { field, formDialog, input, textarea, toast } from "../ui/components.js";

const effectiveTime = () =>
  field("Effective time", input({ name: "validFrom", type: "datetime-local" }), "Optional. When this became true; empty means now.");

function withValidFrom(values, body) {
  const validFrom = localToIso(values.validFrom);
  return validFrom ? { ...body, validFrom } : body;
}

export function observeDialog(ctx, { onDone } = {}) {
  formDialog({
    title: "Record an observation",
    description: `Adds a fact to ${ctx.agent.name}'s memory, with both clocks recorded.`,
    submitLabel: "Remember",
    submitIcon: "plus",
    children: [
      field("Content", textarea({ name: "content", required: true, rows: 4 })),
      field("Source", input({ name: "source", required: true, placeholder: "Where this came from" })),
      effectiveTime(),
    ],
    onSubmit: async (values) => {
      const created = await ctx.api.post(`agents/${ctx.agent.id}/memory`, withValidFrom(values, { content: values.content, source: values.source }));
      toast("Observation recorded", "ok");
      onDone?.(created);
    },
  });
}

/** Correcting keeps the old version in history: its belief interval closes, a successor opens. */
export function correctDialog(ctx, memory, { onDone } = {}) {
  formDialog({
    title: "Correct this fact",
    description: "The current version stays in the timeline as history; the correction becomes the believed version.",
    submitLabel: "Save correction",
    children: [
      field("Replacement", textarea({ name: "content", required: true, rows: 4, value: memory.content })),
      field("Source", input({ name: "source", required: true })),
      field("Reason", input({ name: "reason", required: true, placeholder: "Why the record changes" })),
      effectiveTime(),
    ],
    onSubmit: async (values) => {
      const next = await ctx.api.post(`agents/${ctx.agent.id}/memory/${memory.id}/correct`,
        withValidFrom(values, { content: values.content, source: values.source, reason: values.reason }));
      toast("Correction saved", "ok");
      onDone?.(next);
    },
  });
}
