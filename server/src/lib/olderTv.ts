/**
 * TV browsers too old for the normal web UI (it's built for Chromium 85: Samsung TVs from 2022),
 * which get the one built for them, older.html (web/vite.older.config.ts). Samsung's browser
 * says which Tizen it is but not always which Chromium: 5.5 is 2020 (69), 6.0 is 2021 (76).
 */
export function isOlderTv(userAgent: string | undefined): boolean {
  const ua = userAgent ?? '';
  const tizen = /Tizen\s?(\d+(?:\.\d+)?)/.exec(ua);
  if (tizen) return Number(tizen[1]) < 6.5;
  const chrome = /Chrome\/(\d+)/.exec(ua);
  return /Web0S|webOS|NetfishTV/.test(ua) && !!chrome && Number(chrome[1]) < 85;
}

/** Samsung and LG TVs' own browser, with no Netfish app around it: their video player fetches the film itself, without the sign-in cookie. */
export const isBrowserTv = (userAgent: string | undefined) => /Tizen|SMART-TV|Web0S|webOS/.test(userAgent ?? '');
