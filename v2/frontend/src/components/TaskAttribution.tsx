import type { Task } from "../lib/tasks";

export function BotAvatar({ bot }: { bot: string }) {
  let hue = 0;
  for (const char of bot) hue = (31 * hue + char.charCodeAt(0)) % 360;
  return <span aria-hidden="true" className="inline-grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold text-white"
      style={{ backgroundColor: `hsl(${hue} 48% 30%)` }}>
      {bot.split(/[-\s]+/).filter(Boolean).slice(0, 2).map(word => word[0]).join("").toUpperCase() || "-"}
    </span>;
}

export function AttributionChips({ task }: { task: Task }) {
  const { agent: bot, model } = task;
  if (!bot && !model) return null;
  const label = [bot && `Worked on by ${bot}`, model && `${bot ? "model" : "Uses"} ${model}`].filter(Boolean).join(", ");
  return <span role="img" aria-label={label} title={label} className="flex max-w-full items-center gap-1.5">
    {bot && <BotAvatar bot={bot} />}
    {model && <span aria-hidden="true" className="tag min-w-0 whitespace-normal">{model}</span>}
  </span>;
}

export function AttributionFields({ task, busy }: { task: Task; busy: boolean }) {
  return <div className="grid gap-3 sm:grid-cols-2">
    {(["agent", "model"] as const).map(field => (
      <label key={field} className="min-w-0">
        <span className="eyebrow mb-1 block">{field === "agent" ? "Bot" : "Model"}</span>
        <input key={task[field]} name={field} className="field w-full" defaultValue={task[field] ?? ""}
          maxLength={32} pattern={String.raw`[a-z0-9\-]{1,32}`} title="Use 1–32 lowercase letters, digits or hyphens."
          autoCapitalize="none" spellCheck={false} disabled={busy} aria-describedby={`slug-hint-${task.id}`} />
      </label>
    ))}
    <p id={`slug-hint-${task.id}`} className="text-xs text-muted sm:col-span-2">Use 1–32 lowercase letters, digits or hyphens. Leave blank to clear.</p>
  </div>;
}
