'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { approvedVideos, SKIP_VOTES, validDuration, type VideoPanel as Panel, type VideoItem } from '@/lib/video-requests';
import type { VideoControl } from '@/lib/video-session';
import styles from './videos.module.css';

function duration(seconds?: number) {
  const n = Math.ceil(seconds ?? 0);
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}

export function VideoPanel({ secret }: { secret: string }) {
  const [data, setData] = useState<Panel>();
  const [review, setReview] = useState<number>();
  const [seconds, setSeconds] = useState<number>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const revision = useRef(0);
  const request = useCallback(async (body?: VideoControl) => {
    const res = await fetch('/api/videos', { cache:'no-store', signal:AbortSignal.timeout(12000),
      method:body ? 'POST' : 'GET', headers:{ Authorization:'Bearer ' + secret, 'Content-Type':'application/json' },
      body:body && JSON.stringify(body) });
    const result = await res.json().catch(() => null);
    if (!res.ok || !result) throw Error(result?.error || 'Unable to reach video controls.');
    return result;
  }, [secret]);

  const refresh = useCallback(async () => {
    const seq = ++revision.current;
    try {
      const panel = await request();
      if (seq === revision.current) { setData(panel); setOffline(false); }
    } catch { if (seq === revision.current) setOffline(true); }
  }, [request]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const selected = data?.queue.find(q => q.number === review && !q.approved);
  useEffect(() => {
    function message(e: MessageEvent) {
      if (!selected || !frame.current || e.origin !== location.origin || e.source !== frame.current.contentWindow ||
          e.data?.channel !== 'elroy-video' || e.data.id !== selected.id) return;
      const { event, seconds: length } = e.data;
      if (event === 'playing' && validDuration(length)) {
        setSeconds(length);
        setNotice(duration(length) + ' • Preview starts muted. Check the content before approval.');
      } else if (event !== 'ended') {
        setSeconds(undefined);
        setNotice(event === 'long' ? 'Over 5 minutes. This video cannot be approved.' : 'Preview unavailable or restricted. Approval locked.');
      }
    }
    window.addEventListener('message', message);
    return () => window.removeEventListener('message', message);
  }, [selected]);

  function preview(item?: VideoItem) {
    setReview(item?.number);
    setSeconds(undefined);
    setNotice('Checking playback and duration…');
    setError('');
  }
  async function send(input: VideoControl) {
    if (busy) return;
    setBusy(true);
    setError('');
    if (input.action === 'play') preview();
    try {
      await request(input);
      if (input.number === review) preview();
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Please retry.'); }
    finally { setBusy(false); }
  }

  if (!data) return <p role="status">{offline ? 'Video controls unavailable. Retrying…' : 'Loading video requests…'}</p>;
  const current = data.current;
  const pending = data.queue.filter(q => !q.approved);
  const ready = approvedVideos(data);
  const why = current ? 'A video is active' : !data.live ? 'Requires a live stream' : !data.connected ? 'Connect OBS first' : '';
  function row(item: VideoItem) {
    const here = selected?.number === item.number;
    const ref = { number:item.number, id:item.id };
    return <article key={item.number}>
      <div className={styles.row}>
        <div className={styles.thumb}>
          <img src={'https://i.ytimg.com/vi/' + item.id + '/mqdefault.jpg'} referrerPolicy="no-referrer" alt="" />
          {item.seconds && <span>{duration(item.seconds)}</span>}
        </div>
        <div className={styles.info}>
          <small>#{item.number} · @{item.user}{item.approved && ' · ' + item.votes.length + ' votes'}</small>
          <strong>{item.title}</strong>
          <p>{item.author}</p>
        </div>
      </div>
      {here && <div className={styles.preview}>
        <small>PRIVATE PREVIEW</small>
        <iframe ref={frame} title="Private YouTube preview" referrerPolicy="origin" allow="autoplay; encrypted-media"
          src={'/elroy-video.html?preview=1&id=' + item.id} />
        <p role="status">{notice}</p>
      </div>}
      <div className={styles.actions}>
        {item.approved ? <button className={styles.live} title={why} disabled={busy || offline || !!why}
          onClick={() => void send({ action:'play', ...ref })}>▶ Play on stream</button> :
          <>
            <button disabled={busy} onClick={() => preview(here ? undefined : item)}>{here ? 'Close preview' : 'Preview privately'}</button>
            <button className={styles.primary} disabled={busy || !here || !seconds || offline}
              onClick={() => void send({ action:'approve', ...ref, seconds })}>Approve</button>
          </>}
        <button disabled={busy} onClick={() => void send({ action:'reject', ...ref })}>{item.approved ? 'Remove' : 'Reject'}</button>
      </div>
    </article>;
  }

  return <div className={styles.panel}>
    <section>
      <div className={styles.row}>
        <div className={styles.info}><h2>Video requests</h2>
          <p>{data.open ? 'Open to chat · !vr + YouTube link' : 'Submissions closed'}</p></div>
        <button className={data.open ? '' : styles.primary} disabled={busy}
          onClick={() => void send({ action:data.open ? 'close' : 'open' })}>{data.open ? 'Close requests' : 'Open requests'}</button>
      </div>
      <div className={styles.setup}>
        <small>{data.live ? 'Twitch live' : 'Twitch offline'} · {data.connected ? 'OBS connected' : 'OBS disconnected'}</small>
        <button onClick={async () => {
          try { await navigator.clipboard.writeText(location.origin + '/video#' + data.token); setCopied('Copied'); }
          catch { setCopied('Allow clipboard access and retry'); }
          setTimeout(() => setCopied(''), 3500);
        }}>{copied || 'Copy OBS source URL'}</button>
      </div>
      <p>Add the copied URL as a separate OBS Browser Source at 1280 × 720. Keep it active and visible. It stays transparent between videos.</p>
      <p>Preview privately on headphones, outside captured desktop audio. Keep this panel off stream. Approval only adds to the queue.</p>
    </section>
    {offline && <p role="alert">Connection lost. Hide the video source in OBS if needed. Retrying…</p>}
    {error && <p role="alert">{error}</p>}
    {current ? <section className={styles.now}>
      <small>{current.stopping ? 'STOPPING' : current.playing ? 'ON STREAM' : 'STARTING'} · @{current.item.user}</small>
      <h2>{current.item.title}</h2>
      <div className={styles.row}>
        <p>🔥 {current.fire} · Trash {current.trash} · Skip {current.skip}/{SKIP_VOTES}</p>
        <button className={styles.stop} disabled={busy || current.stopping} onClick={() => void send({ action:'stop',run:current.run })}>■ Stop video</button>
      </div>
    </section> : data.note && <p role="status">{data.note}</p>}
    <section>
      <h2>Private review · {pending.length}</h2>
      {pending.length ? pending.map(row) : <p>New submissions appear here. One per viewer, up to 5 minutes each.</p>}
    </section>
    <section>
      <h2>Approved · {ready.length}</h2>
      <p>{why || 'Ready for playback'} · Votes sort the list. Only you start each video.</p>
      {ready.map(row)}
    </section>
    {!!data.top.length && <section><h2>Community favorites</h2>
      {data.top.map(t => <p key={t.id}>+{t.fire-t.trash} · {t.title} · @{t.user}</p>)}
    </section>}
  </div>;
}
