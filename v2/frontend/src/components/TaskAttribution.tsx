import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { Task } from "../lib/tasks";

interface Registry {
  bots: Record<string, string>;
  models: Record<string, string>;
}

const RegistryContext = createContext<Registry | null>(null);

export function RegistryProvider({ children }: { children: ReactNode }) {
  const [registry, setRegistry] = useState<Registry | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/registry", { signal: controller.signal })
      .then(async response => {
        if (response.ok) setRegistry(await response.json());
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>;
}

function displayName(entries: Record<string, string> | undefined, slug: string | null) {
  return slug && entries && Object.prototype.hasOwnProperty.call(entries, slug) ? entries[slug] : slug;
}

export function AttributionChips({ task }: { task: Task }) {
  const registry = useContext(RegistryContext);
  const bot = displayName(registry?.bots, task.agent);
  const model = displayName(registry?.models, task.model);
  if (!bot && !model) return null;
  const label = [bot && `Worked on by ${bot}`, model && `${bot ? "model" : "Uses"} ${model}`].filter(Boolean).join(", ");
  let hue = 0;
  for (const char of task.agent ?? "") hue = (31 * hue + char.charCodeAt(0)) % 360;
  return <span role="img" aria-label={label} title={label} className="flex max-w-full items-center gap-1.5">
    {bot && <span aria-hidden="true" className="inline-grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold text-white"
      style={{ backgroundColor: `hsl(${hue} 48% 30%)` }}>
      {bot.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}
    </span>}
    {model && <span aria-hidden="true" className="tag min-w-0 whitespace-normal">{model}</span>}
  </span>;
}

export function AttributionFields({ task, busy }: { task: Task; busy: boolean }) {
  const registry = useContext(RegistryContext);
  return <div className="grid gap-3 sm:grid-cols-2">
    {(["agent", "model"] as const).map(field => {
      const name = field === "agent" ? "Bot" : "Model";
      const options = registry?.[field === "agent" ? "bots" : "models"];
      const current = task[field];
      return <label key={field} className="min-w-0">
        <span className="eyebrow mb-1 block">{name}</span>
        <select key={current} name={field} className="field w-full" defaultValue={current ?? ""} disabled={busy || !options}>
          <option value="">No {name.toLowerCase()}</option>
          {current && (!options || !Object.prototype.hasOwnProperty.call(options, current)) && <option value={current}>{current}</option>}
          {Object.entries(options ?? {}).map(([slug, label]) => <option key={slug} value={slug}>{label}</option>)}
        </select>
      </label>;
    })}
  </div>;
}
