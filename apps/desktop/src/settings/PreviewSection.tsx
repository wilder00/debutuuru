import { Trash2 } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useSettings } from "./SettingsProvider";

type SectionProps = { title: string; children: ReactNode };

/** Folders trusted to run the scripts of their HTML pages (HtmlView.tsx). */
export function PreviewSection({ Section }: { Section: ComponentType<SectionProps> }) {
  const { t } = useTranslation();
  const { preview, updatePreview } = useSettings();
  const set = (path: string, network: boolean | null) =>
    updatePreview({
      trusted: network === null ? preview.trusted.filter((f) => f.path !== path) : preview.trusted.map((f) => (f.path === path ? { ...f, network } : f)),
    });

  return (
    <Section title={t("settings.preview.title")}>
      <p className="hint">{t("settings.preview.hint")}</p>
      {preview.trusted.length === 0 ? (
        <p className="hint">{t("settings.preview.empty")}</p>
      ) : (
        preview.trusted.map((f) => (
          <div key={f.path} className="trusted-row">
            <span className="mono trusted-path" title={f.path}>
              {f.path}
            </span>
            <label className="check">
              <input type="checkbox" checked={f.network} onChange={(e) => set(f.path, e.target.checked)} />
              <span>{t("settings.preview.network")}</span>
            </label>
            <button className="icon-btn" onClick={() => set(f.path, null)} title={t("settings.preview.remove")}>
              <Trash2 size={14} />
            </button>
          </div>
        ))
      )}
    </Section>
  );
}
