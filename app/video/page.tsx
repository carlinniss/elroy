'use client';

import { useEffect, useRef, useState } from 'react';
import type { VideoSignal } from '@/lib/video-requests';
import styles from './video.module.css';

export default function VideoSource() {
  const host = useRef<HTMLDivElement>(null);
  const [requester, setRequester] = useState<string>();
  useEffect(() => {
    const token = location.hash.slice(1);
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const source = crypto.randomUUID();
    let frame: HTMLIFrameElement | undefined;
    let current: VideoSignal | undefined;
    let event: 'playing' | 'ended' | 'failed' | 'closed' | undefined;
    let last = Date.now();
    let busy = false;
    let disposed = false;
    function clear() {
      frame?.remove();
      frame = undefined;
      setRequester(undefined);
    }
    function receive(e: MessageEvent) {
      if (!frame || e.origin !== location.origin || e.source !== frame.contentWindow ||
          e.data?.channel !== 'elroy-video' || e.data.id !== current?.id) return;
      event = e.data.event === 'playing' ? 'playing' : e.data.event === 'ended' ? 'ended' : 'failed';
      if (event === 'playing') setRequester(current?.requestedBy);
      else clear();
      void poll();
    }
    async function poll() {
      if (disposed || busy) return;
      busy = true;
      const sent = event;
      try {
        const res = await fetch('/api/videos', { method:'POST', signal:AbortSignal.timeout(3500),
          headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + token },
          body:JSON.stringify({ action:'heartbeat', source, run:current?.run, event:sent }) });
        if (!res.ok) throw Error();
        const next: (VideoSignal & { close?: string }) | null = await res.json();
        if (disposed) return;
        last = Date.now();
        if (!next) {
          clear();
          current = event = undefined;
        } else if (next.close) {
          clear();
          current = { run:next.close, id:'' };
          event = 'closed';
        } else if (next.run !== current?.run && /^[A-Za-z0-9_-]{11}$/.test(next.id)) {
          clear();
          current = next;
          event = undefined;
          frame = document.createElement('iframe');
          frame.allow = 'autoplay; encrypted-media';
          frame.referrerPolicy = 'origin';
          frame.title = 'Host-selected YouTube video';
          frame.style.cssText = 'display:block;width:100vw;height:100vh;border:0';
          frame.src = '/elroy-video.html?id=' + next.id;
          host.current?.appendChild(frame);
        }
      } catch {
        // A separate watchdog blanks the source even when requests hang.
      } finally {
        busy = false;
        if (event && sent !== event) void poll();
      }
    }
    window.addEventListener('message', receive);
    void poll();
    const timer = setInterval(() => {
      if (frame && Date.now() - last > 5500) {
        clear();
        event = 'failed';
      }
      void poll();
    }, 1500);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener('message', receive);
      clear();
    };
  }, []);
  return <>
    <div ref={host} />
    {requester && <div className={styles.credit}>
      <span>Requested by</span>
      <strong>@{requester}</strong>
    </div>}
  </>;
}
