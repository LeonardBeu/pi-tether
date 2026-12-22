/**
 * Flutter-web interaction helpers.
 *
 * The app renders to canvas; Playwright only sees the engine's semantics tree
 * (flt-semantics elements), which the engine builds after the
 * flt-semantics-placeholder receives a CLICK (web_ui engine: the placeholder
 * listens for "click" and then enables semantics). Semantics nodes carry
 * pointer-events: none, so locator clicks fail actionability — we read their
 * bounding boxes and drive real mouse clicks at the canvas instead.
 */
import { expect, type Page } from "@playwright/test";
import { seedApp, waitAppConnected } from "./seed.ts";

/** Composer layout at the pinned 1280x900 viewport (see playwright.config). */
const INPUT_POS = { x: 835, y: 851 };

const COUNT_SEMANTICS = () => {
  let n = 0;
  const visit = (root: Document | ShadowRoot): void => {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.tagName.toLowerCase() === "flt-semantics") n += 1;
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  visit(document);
  return n;
};

/** Enable the semantics tree; retry the placeholder click until nodes appear. */
export async function enableSemantics(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        await page.evaluate(() => {
          document
            .querySelector("flt-semantics-placeholder")
            ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await page.waitForTimeout(400);
        return page.evaluate(COUNT_SEMANTICS);
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0);
}

/** Click the smallest semantics node whose text contains `text`. */
export async function clickSemantics(page: Page, text: string, minX?: number): Promise<void> {
  // The semantics tree builds asynchronously after enable; poll for the node.
  const findCenter = (): Promise<{ x: number; y: number } | null> =>
    page.evaluate(
      ({ t, minXArg }) => {
        const cands: { x: number; y: number; area: number }[] = [];
        // Flutter exposes markdown/radio labels via aria-label, plain Text via
        // textContent — match either.
        const label = (el: Element): string =>
          `${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`;
        const visit = (root: Document | ShadowRoot): void => {
          for (const el of Array.from(root.querySelectorAll("*"))) {
            if (el.tagName.toLowerCase() === "flt-semantics") {
              if (label(el).includes(t)) {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && (minXArg === null || r.x >= minXArg)) {
                  cands.push({
                    x: r.x + r.width / 2,
                    y: r.y + r.height / 2,
                    area: r.width * r.height,
                  });
                }
              }
            }
            if (el.shadowRoot) visit(el.shadowRoot);
          }
        };
        visit(document);
        if (cands.length === 0) return null;
        return cands.reduce((a, b) => (b.area < a.area ? b : a));
      },
      { t: text, minXArg: minX ?? null },
    );
  // Wait for the node's center to be STABLE across 3 consecutive reads:
  // during Flutter dialogs/repaints the semantics rect lags the canvas, and
  // a single read returns mid-animation coordinates → click misses
  // (models.spec flake: dialog scrim swallowed the click, dialog stayed open).
  let prev: { x: number; y: number } | null = null;
  let center: { x: number; y: number } | null = null;
  await expect
    .poll(
      async () => {
        const c = await findCenter();
        if (c === null || prev === null || Math.abs(c.x - prev.x) >= 2 || Math.abs(c.y - prev.y) >= 2) {
          prev = c;
          return false;
        }
        center = c;
        return true;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  await page.mouse.click(center!.x, center!.y);
}

/** All semantics text concatenated (for substring assertions). */
export async function semanticsText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = [];
    const visit = (root: Document | ShadowRoot): void => {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (el.tagName.toLowerCase() === "flt-semantics") {
          parts.push(`${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`);
        }
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(document);
    return parts.join("\n");
  });
}

export async function sendChat(page: Page, text: string): Promise<void> {
  await page.mouse.click(INPUT_POS.x, INPUT_POS.y);
  await page.keyboard.type(text, { delay: 10 });
  await page.keyboard.press("Enter");
}

/** Seed localStorage, open the app, open the mock's chat, enable semantics. */
export async function bootChat(page: Page): Promise<void> {
  await seedApp(page);
  await waitAppConnected(page);
  await page.waitForTimeout(1000);
  // Session-tile click by canvas coordinates: the sidebar's semantics nodes
  // only materialize after the first canvas repaint, and the tile is the
  // thing that triggers that repaint (layout pinned by the 1280x900 viewport).
  await page.mouse.click(183, 255);
  await page.waitForTimeout(500);
  await enableSemantics(page);
  await page.waitForTimeout(500);
}