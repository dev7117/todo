import type { Item } from "../lib/briefing";

export default function Title({ item }: { item: Item }) {
  try {
    if (item.link && ["http:", "https:"].includes(new URL(item.link).protocol)) {
      return <a href={item.link} className="font-medium underline decoration-edge underline-offset-4 hover:decoration-current">{item.title}</a>;
    }
  } catch { /* A title remains readable without a usable destination. */ }
  return <span className="font-medium">{item.title}</span>;
}
