import { useEffect, useRef, useState } from 'react';

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const update = () => setMatches(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** Phone-sized screens get the touch layout (cards, full-screen sheets, bottom navigation). */
export const useIsMobile = () => useMediaQuery('(max-width: 760px)');

// ---- Back closes whatever is open ----
//
// On a phone, swiping back (or the back button) should close the panel that is open, not leave the page under it.
// Each open panel adds one step to the browser's history; going back removes that step and closes the panel, and
// closing the panel any other way removes the step again so history never fills up with leftovers.
const openPanels: { id: number; close: () => void }[] = [];
let panelSeq = 0;
let ownBacks = 0;
let listening = false;

function onPop() {
  if (ownBacks > 0) {
    // We went back ourselves after a panel was closed with its own button: nothing more to close.
    ownBacks--;
    return;
  }
  const top = openPanels.pop();
  top?.close();
}

/** While the calling component is mounted, going back closes it (calls `onClose`) and stays on the page. */
export function useBackToClose(onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!listening) {
      window.addEventListener('popstate', onPop);
      listening = true;
    }
    const id = ++panelSeq;
    openPanels.push({ id, close: () => closeRef.current() });
    window.history.pushState({ ...(window.history.state ?? {}), maniPanel: id }, '');
    return () => {
      const i = openPanels.findIndex((p) => p.id === id);
      if (i < 0) return; // closed by going back: the step is already gone
      openPanels.splice(i, 1);
      // Closed some other way. Remove our step, unless the page has since moved on to another address.
      if (window.history.state?.maniPanel === id) {
        ownBacks++;
        window.history.back();
      }
    };
  }, []);
}
