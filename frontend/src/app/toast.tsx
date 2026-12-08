// Short confirmations ("Saved $42.50 to Groceries"). One polite live region,
// so screen readers announce each message once. Errors stay next to the thing
// that failed; the one exception is a one-tap control that has already put
// itself back (the checkbook tick), whose failure is a `tone: "error"` toast
// with the alert icon. Shown at the top, clear of the thumb zone, the tab bar
// and bottom sheets.
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Icon } from "../components/Icon.tsx";

export type ToastTone = "info" | "error";

interface ToastItem {
  id: number;
  text: string;
  tone: ToastTone;
}

type ShowToast = (text: string, options?: { tone?: ToastTone }) => void;

const ToastContext = createContext<ShowToast | null>(null);

export function useToast(): ShowToast {
  const show = useContext(ToastContext);
  if (!show) throw new Error("useToast outside ToastProvider");
  return show;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const show = useCallback<ShowToast>((text, options) => {
    const id = next.current++;
    // One at a time: the newest replaces the last.
    setItems([{ id, text, tone: options?.tone ?? "info" }]);
    window.setTimeout(() => {
      setItems((all) => all.filter((t) => t.id !== id));
    }, 4000);
  }, []);
  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        className="pt-safe pointer-events-none fixed inset-x-0 top-0 z-50 flex flex-col items-center gap-2 px-4"
        data-testid="toasts"
      >
        {items.map((t) => (
          <div
            key={t.id}
            // rounded-xl is the pill radius of one line; with more lines a full
            // pill's corners would cut into the text.
            className="flex max-w-md items-center gap-2 rounded-xl bg-fg px-4 py-2.5 text-sm font-medium text-canvas shadow-2"
            data-tone={t.tone}
          >
            <Icon
              name={t.tone === "error" ? "alert" : "check"}
              size={18}
              className="shrink-0"
            />
            <span className="min-w-0 wrap-anywhere">{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
