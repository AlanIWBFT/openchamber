import React from 'react';

export const useRevealWhileOpen = (following: boolean) => React.useCallback((row: HTMLDivElement | null) => {
  if (!following) return;
  const content = row?.parentElement;
  const list = content?.parentElement;
  if (!row || !content || !list) return;
  let previous: { top: number; limit: number } | undefined;
  const reveal = () => {
    const top = list.scrollTop;
    const limit = list.scrollHeight - list.clientHeight;
    if (previous && top !== previous.top) {
      const clamped = limit < previous.limit && top < previous.top && Math.abs(top - limit) <= 1;
      if (!clamped) return disconnect();
    }
    previous = { top, limit };
    const bounds = row.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (bounds.top < viewport.top) list.scrollTop += bounds.top - viewport.top;
    else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom;
    previous.top = list.scrollTop;
  };
  const onScroll = () => {
    if (list.scrollTop !== previous?.top) reveal();
  };
  const observer = new ResizeObserver(reveal);
  const disconnect = () => {
    observer.disconnect();
    list.removeEventListener('scroll', onScroll);
  };
  list.addEventListener('scroll', onScroll);
  observer.observe(row);
  observer.observe(content);
  observer.observe(list);
  return disconnect;
}, [following]);
