// Browser shim for shared desktop renderer modules (dom.js, code.js, markdown.js)
// when loaded inside the Remote Web Companion outside Electron.
const w = window as unknown as { lmx?: Record<string, unknown> };
if (!w.lmx) {
  w.lmx = {
    platform: 'web',
    copy: (text: string) => {
      try {
        if (navigator.clipboard?.writeText) {
          return navigator.clipboard.writeText(String(text || '')).then(() => true, () => false);
        }
      } catch {
        // ignore clipboard denial
      }
      return Promise.resolve(false);
    },
    openLink: (url: string) => {
      try {
        if (/^https?:\/\//i.test(String(url || ''))) {
          window.open(url, '_blank', 'noopener,noreferrer');
          return Promise.resolve(true);
        }
      } catch {
        // ignore popup block
      }
      return Promise.resolve(false);
    },
  };
}
