import React, { createContext, useCallback, useContext, useLayoutEffect, useState } from "react";

export type ThemeMode = "light" | "dark" | "system";

export const DEFAULT_ACCENT = "#4f6ef7";

export const ACCENT_PRESETS = [
  { name: "Blue", value: "#4f6ef7" },
  { name: "Violet", value: "#7c5cf5" },
  { name: "Green", value: "#16a36a" },
  { name: "Orange", value: "#ea6a2e" },
  { name: "Pink", value: "#e0457b" },
  { name: "Clay", value: "#be603c" },
];

const MODE_KEY = "todo-theme-mode";
const ACCENT_KEY = "todo-accent";

interface ThemeContextValue {
  mode: ThemeMode;
  accent: string;
  resolvedDark: boolean;
  setMode: (mode: ThemeMode) => void;
  setAccent: (accent: string) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  mode: "system",
  accent: DEFAULT_ACCENT,
  resolvedDark: false,
  setMode: () => {},
  setAccent: () => {},
});

export function useTheme() {
  return useContext(ThemeContext);
}

function hexToRgbTriplet(hex: string): [number, number, number] | null {
  const match = hex.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!match) return null;
  const value = parseInt(match[1], 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

type RGB = [number, number, number];

function luminance(rgb: RGB) {
  const [r, g, b] = rgb.map(channel => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: RGB, b: RGB) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const white: RGB = [255, 255, 255];
const black: RGB = [0, 0, 0];

function mix(rgb: RGB, toward: RGB, amount: number) {
  return rgb.map((c, i) => Math.round(c + (toward[i] - c) * amount)) as RGB;
}

// Derive both variants from the saved swatch, including older custom colors.
// Check labels against the tint as well as the surface behind plain text.
function applyAccent(accent: string, dark: boolean) {
  const base = hexToRgbTriplet(accent) ?? hexToRgbTriplet(DEFAULT_ACCENT)!;
  const surface: RGB = dark ? [22, 22, 22] : [250, 250, 250];
  const ink = dark ? white : black;
  const fill = dark ? mix(base, white, 0.13) : base;
  const subtle = mix(surface, base, dark ? 0.18 : 0.10);
  function shade(minimum: number) {
    for (let i = 0; i < 100; i++) {
      const candidate = mix(base, ink, i / 100);
      if (Math.min(contrast(candidate, subtle), contrast(candidate, surface)) >= minimum) return candidate;
    }
    return ink;
  }
  const tokens = {
    fill, ink: contrast(fill, black) >= contrast(fill, white) ? black : white,
    text: shade(5), subtle, ring: shade(3.2),
  };
  for (const [name, rgb] of Object.entries(tokens)) {
    document.documentElement.style.setProperty(`--c-accent-${name}`, rgb.join(" "));
  }
}

function systemPrefersDark() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function resolveDark(mode: ThemeMode) {
  return mode === "dark" || (mode === "system" && systemPrefersDark());
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    const stored = localStorage.getItem(MODE_KEY);
    return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
  });
  const [accent, setAccentState] = useState<string>(
    () => localStorage.getItem(ACCENT_KEY) ?? DEFAULT_ACCENT
  );
  const [resolvedDark, setResolvedDark] = useState(() => resolveDark(mode));

  useLayoutEffect(() => {
    const apply = () => {
      const dark = resolveDark(mode);
      document.documentElement.classList.toggle("dark", dark);
      applyAccent(accent, dark);
      setResolvedDark(dark);
    };
    apply();
    if (mode !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [mode, accent]);

  const setMode = useCallback((next: ThemeMode) => {
    localStorage.setItem(MODE_KEY, next);
    setModeState(next);
  }, []);

  const setAccent = useCallback((next: string) => {
    localStorage.setItem(ACCENT_KEY, next);
    setAccentState(next);
  }, []);

  return (
    <ThemeContext.Provider value={{ mode, accent, resolvedDark, setMode, setAccent }}>
      {children}
    </ThemeContext.Provider>
  );
}
