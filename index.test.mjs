import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

let sequence = 0;
const response = (body, cookies = []) => ({
  ok: true, status: 200, json: async () => body, headers: { getSetCookie: () => cookies },
});

async function setup(handler, savedSession) {
  const storage = new Map(savedSession ? [["session", structuredClone(savedSession)]] : []);
  const prompts = [];
  const storageReads = [];
  globalThis.host = {
    storage: { get: (k) => { storageReads.push(k); return storage.get(k); }, set: (k, v) => storage.set(k, structuredClone(v)), remove: (k) => storage.delete(k) },
    crypto: {
      md5: (text) => createHash("md5").update(text).digest("hex"),
      aesEcbEncrypt: (key, text) => {
        const c = createCipheriv("aes-128-ecb", key, null);
        return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex");
      },
    },
    signInPrompt: (prompt) => prompts.push(prompt),
  };
  globalThis.fetch = handler;
  const plugin = await import(`./index.js?test=${++sequence}`);
  return { plugin, storage, prompts, storageReads };
}

function decode(body) {
  const encrypted = new URLSearchParams(body).get("params");
  const c = createDecipheriv("aes-128-ecb", "e82ckenh8dichen8", null);
  const text = Buffer.concat([c.update(Buffer.from(encrypted, "hex")), c.final()]).toString();
  const [path, json, digest] = text.split("-36cd479b6b5-");
  assert.equal(digest, createHash("md5").update(`nobody${path}use${json}md5forencrypt`).digest("hex"));
  return { path, data: JSON.parse(json) };
}

const song = (id) => ({ id, name: `Song ${id}`, ar: [{ id: 5, name: "Artist" }], al: { id: 6, name: "Album" }, dt: 180000, fee: 1 });

test("public MV cards use a distinct ID and resolve one native stream for sound and video", async () => {
  const signed = "http://vod-fixture.vod.126.net/path?token=a%20b&key=%2F";
  let currentURL = signed;
  const requests = [];
  const { plugin } = await setup(async (address, init) => {
    const url = new URL(address);
    requests.push(url);
    assert.equal(init.headers.Cookie, undefined);
    if (url.pathname === "/api/mv/first") return response({ code: 200, data: [{ id: 5, name: "MV", artistName: "Artist", duration: 192000, cover: "http://p1.music.126.net/wide.jpg" }] });
    assert.equal(url.pathname, "/api/song/enhance/play/mv/url");
    assert.equal(url.searchParams.get("id"), "5");
    assert.equal(url.searchParams.get("r"), "240");
    return response({ code: 200, data: { id: 5, code: 200, url: currentURL, size: 2048, fee: 0 } });
  }, { cookies: { MUSIC_U: "synthetic" } });
  const [section] = (await plugin.browse({ page: "music-videos" })).sections;
  assert.equal(section.trackLayout, "videos");
  const [track] = section.tracks;
  assert.equal(track.id, "mv:5");
  assert.equal(track.artists[0].name, "Artist");
  assert.equal(track.album.imageUrl, "https://p1.music.126.net/wide.jpg");
  const options = { id: track.id, quality: "standard" };
  const [audio, video] = await Promise.all([plugin.stream(options), plugin.video(options)]);
  assert.equal(requests.length, 2);
  assert.equal(audio.url, video.url);
  assert.deepEqual(audio.headers, video.headers);
  assert.equal(audio.type, "m4a");
  assert.equal(video.url, signed.replace("http:", "https:"));
  currentURL = `${signed}&refresh=1`;
  const renewed = await plugin.stream(options);
  assert.equal(renewed.url, currentURL.replace("http:", "https:"));
  assert.equal(requests.length, 3);
});

test("ordinary songs resolve their linked MV without changing the audio stream", async () => {
  const calls = [];
  const { plugin } = await setup(async (address, init) => {
    const url = new URL(address); calls.push(url.pathname);
    if (url.pathname === "/eapi/v3/song/detail") {
      assert.deepEqual(JSON.parse(decode(init.body).data.c), [{ id: 7 }]);
      return response({ code: 200, songs: [{ ...song(7), mv: 5 }] });
    }
    if (url.pathname === "/api/song/enhance/play/mv/url") {
      assert.equal(url.searchParams.get("id"), "5");
      return response({ code: 200, data: { id: 5, code: 200, url: "https://fixture.vod.126.net/movie.mp4" } });
    }
    assert.equal(url.pathname, "/eapi/song/enhance/player/url/v1");
    return response({ code: 200, data: [{ id: 7, code: 200, type: "mp3", url: "https://m1.music.126.net/audio.mp3" }] });
  });
  const [first, second] = await Promise.all([plugin.video({ id: "7" }), plugin.video({ id: "7" })]);
  assert.equal(first.url, "https://fixture.vod.126.net/movie.mp4");
  assert.deepEqual(first, second);
  assert.equal(calls.length, 2);
  assert.equal((await plugin.stream({ id: "7" })).type, "mp3");
  assert.equal(calls.at(-1), "/eapi/song/enhance/player/url/v1");
  await plugin.video({ id: "7" });
  assert.equal(calls.length, 5); // Completed media URLs are not cached.
});

test("songs without MV and podcast episodes do not request an MV URL", async () => {
  for (const mv of [undefined, 0, -1, "5", 1.5]) {
    let calls = 0;
    const { plugin } = await setup(async address => {
      calls++;
      assert.equal(new URL(address).pathname, "/eapi/v3/song/detail");
      return response({ code: 200, songs: [{ ...song(7), mv }] });
    });
    await assert.rejects(plugin.video({ id: "7" }), { code: "unavailable" });
    await assert.rejects(plugin.video({ id: "program:7:8" }), { code: "unavailable" });
    assert.equal(calls, 1);
  }
});

test("MV refuses paid, cross-origin and mismatched responses", async () => {
  const data = { id: 5, code: 200, url: "https://test.vod.126.net/a" };
  for (const change of [{ fee: 1 }, { mvFee: 1 }, { id: 6 }, { url: "https://fake.vod.126.net.evil.test/a" }, { url: "https://user@ok.vod.126.net/a" }]) {
    const { plugin } = await setup(async () => response({ code: 200, data: { ...data, ...change } }));
    await assert.rejects(plugin.video({ id: "mv:5" }), { code: "unavailable" });
  }
});

test("session export contains only the verified allowlist and staging does not log in before commit", async () => {
  const answer = (address, init) => {
    assert.equal(new URL(address).pathname, "/api/nuser/account/get");
    assert.equal(init.headers.Cookie, "MUSIC_U=fixture; __csrf=csrf");
    return response({ code: 200, profile: { userId: 42, nickname: "Fixture" } });
  };
  const original = { cookies: { MUSIC_U: "fixture", __csrf: "csrf", NMTID: "device-local", unknown: "not-portable" }, profile: { id: "999" } };
  const source = await setup(answer, original);
  const exported = await source.plugin.exportSession();
  assert.deepEqual(exported, { format: 1, accountId: "42", session: { cookies: { MUSIC_U: "fixture", __csrf: "csrf" } } });
  assert.deepEqual(source.storage.get("session"), original);
  await assert.rejects(source.plugin.stageSession(exported), { code: "unavailable" });
  const target = await setup(answer);
  const staged = await target.plugin.stageSession(exported);
  assert.equal(staged.account.id, "42");
  assert.equal(await target.plugin.account(), null);
  assert.equal(target.storage.has("session"), false);
  assert.throws(() => target.plugin.commitSession({ ticket: "unknown" }), { code: "unavailable" });
  assert.equal(target.plugin.commitSession(staged).id, "42");
  assert.deepEqual(target.storage.get("session").cookies, exported.session.cookies);
  assert.throws(() => target.plugin.commitSession(staged), { code: "unavailable" });
});

test("restore rejects invalid inputs, network failures, account mismatch and signed-out late results", async () => {
  const exported = { format: 1, accountId: "42", session: { cookies: { MUSIC_U: "fixture" } } };
  const profile = () => response({ code: 200, profile: { userId: 42, nickname: "Fixture" } });
  let finish;
  let requests = 0;
  const { plugin, storage } = await setup(() => {
    requests++;
    if (requests === 1) throw new Error("network");
    if (requests < 4) return profile();
    return new Promise(resolve => { finish = resolve; });
  });
  await assert.rejects(plugin.stageSession({ ...exported, format: 2 }), { code: "unavailable" });
  await assert.rejects(plugin.stageSession({ ...exported, session: { cookies: { MUSIC_U: "bad\r\nheader" } } }), { code: "unavailable" });
  assert.equal(requests, 0);
  await assert.rejects(plugin.stageSession(exported), { code: "network" });
  await assert.rejects(plugin.stageSession({ ...exported, accountId: "99" }), { code: "signIn" });
  const staged = await plugin.stageSession(exported);
  plugin.discardSession(staged);
  assert.throws(() => plugin.commitSession(staged), { code: "unavailable" });
  const late = plugin.stageSession(exported);
  plugin.signOut();
  finish(profile());
  await assert.rejects(late, /账号状态已改变/);
  assert.equal(storage.has("session"), false);
});

// Each public search mapping must expose a template, not the full original or
// a fixed small picture that would also be used in Now Playing.
test("search provides sized artwork for tracks, albums, artists, playlists and shows", async () => {
  const picture = "http://p1.music.126.net/fixture.jpg";
  const track = { ...song(1), al: { id: 6, picUrl: picture }, ar: [{ id: 5, img1v1Url: picture }] };
  for (const [kind, key, item] of [
    ["tracks", "songs", track], ["albums", "albums", { id: 6, picUrl: picture }],
    ["artists", "artists", { id: 5, img1v1Url: picture }],
    ["playlists", "playlists", { id: 9, coverImgUrl: picture }],
    ["shows", "djRadios", { id: 8, picUrl: picture }],
  ]) {
    const { plugin } = await setup(async (url) => url.includes("cloudsearch")
      ? response({ code: 200, result: { [key]: [item] } })
      : response({ code: 200, songs: [track], privileges: [] }));
    const record = (await plugin.search({ query: "fixture", kind }))[kind][0];
    const images = kind === "tracks" ? [record.album.imageUrl, record.artists[0].imageUrl] : [record.imageUrl];
    for (const image of images) {
      const url = new URL(image);
      assert.equal(url.protocol, "https:", kind);
      assert.equal(url.searchParams.get("param"), "{size}y{size}", kind);
    }
  }
});

// Only the image CDN understands param; existing query values, fragments and
// non-CDN URLs must survive without redirecting their requests to another host.
test("artwork templates preserve query values and leave other URLs alone", async () => {
  const source = "https://p12.music.126.net/cover.jpg?quality=90&param=200y200&version=v2&param=800y800&label=a%20b&token=a%2Fb#cover";
  const unchanged = [
    "https://images.example/cover.jpg?param=200y200",
    "https://p1.music.126.net.example/cover.jpg",
    "https://m1.music.126.net/cover.jpg",
    "https://p1.music.126.net:8443/cover.jpg",
    "https://user:password@p1.music.126.net/cover.jpg",
    "file:///tmp/cover.jpg", "data:image/png;base64,fixture", "not a URL",
  ];
  const { plugin } = await setup(async () => response({ code: 200, result: {
    albums: [source, ...unchanged, "http://images.example/cover.jpg", "", null].map((picUrl, id) => ({ id, picUrl })),
  } }));
  const albums = (await plugin.search({ query: "fixture", kind: "albums" })).albums;
  const url = new URL(albums[0].imageUrl);
  assert.deepEqual(url.searchParams.getAll("param"), ["{size}y{size}"]);
  assert.equal(url.searchParams.get("quality"), "90");
  assert.equal(url.searchParams.get("version"), "v2");
  assert.equal(url.searchParams.get("label"), "a b");
  assert.equal(url.searchParams.get("token"), "a/b");
  assert.equal(url.hash, "#cover");
  assert.deepEqual(albums.slice(1, 1 + unchanged.length).map(album => album.imageUrl), unchanged);
  assert.deepEqual(albums.slice(-3).map(album => album.imageUrl), ["https://images.example/cover.jpg", "", ""]);
});

// Podcast episodes can have their own cover or fall back to their show; both
// routes need the same size contract as albums and playlist artwork.
test("podcast covers and episode fallbacks use sized artwork", async () => {
  const showPicture = "https://p2.music.126.net/show.jpg";
  const episodePicture = "https://p3.music.126.net/episode.jpg";
  const { plugin } = await setup(async (url) => url.includes("djradio/v2/get")
    ? response({ code: 200, data: { id: 8, picUrl: showPicture } })
    : response({ code: 200, programs: [
      { id: 1, coverUrl: episodePicture, mainSong: { id: 11 } },
      { id: 2, mainSong: { id: 12 } },
    ] }));
  const page = await plugin.show({ id: "8" });
  const covers = [page.show.imageUrl, ...page.episodes.map(episode => episode.album.imageUrl)];
  assert.deepEqual(covers.map(cover => new URL(cover).pathname), ["/show.jpg", "/episode.jpg", "/show.jpg"]);
  assert.ok(covers.every(cover => new URL(cover).searchParams.get("param") === "{size}y{size}"));
});

// Account and comment avatars pass through the host's image loader too.
test("account and comment avatars use the same artwork size contract", async () => {
  const picture = "https://p4.music.126.net/avatar.jpg";
  const { plugin } = await setup(async (url) => url.includes("account/get")
    ? response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: picture } })
    : response({ code: 200, comments: [{ commentId: 9, user: { nickname: "Fixture", avatarUrl: picture } }] }),
  { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const account = await plugin.account();
  const page = await plugin.comments({ trackId: "1" });
  assert.equal(new URL(account.imageUrl).searchParams.get("param"), "{size}y{size}");
  assert.equal(new URL(page.comments[0].avatarUrl).searchParams.get("param"), "{size}y{size}");
});

// MyGo 0.1.6 holds its mutex while importing: top-level storage calls deadlock.
test("module initialization defers host storage until an action", async () => {
  const { plugin, storageReads } = await setup(async () => response({ code: 200 }));
  assert.deepEqual(storageReads, []);
  assert.equal(await plugin.account(), null);
  assert.deepEqual(storageReads, ["session"]);
});

// Details may return IDs in another order and correct search's stale privileges.
test("search preserves order, pages, and uses the account's detail privileges", async () => {
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("cloudsearch")) {
      assert.equal(new URL(url).searchParams.get("offset"), "30");
      return response({ code: 200, result: { songs: [song(1), song(2)], songCount: 90 } });
    }
    const { path, data } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    assert.deepEqual(JSON.parse(data.c), [{ id: 1 }, { id: 2 }]);
    return response({ code: 200, songs: [song(2), song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 0 }] });
  });
  const result = await plugin.search({ query: "song", offset: 30 });
  assert.deepEqual(result.tracks.map((t) => [t.id, t.unavailable]), [["1", false], ["2", true]]);
  assert.equal(result.more, true);
});

// A playlist can contain only a preview of the actual track list.
test("playlist resolves trackIds beyond the preview and retains their order", async () => {
  const { plugin } = await setup(async (url) => url.includes("playlist/detail")
    ? response({ code: 200, playlist: { id: 9, name: "List", trackCount: 3, tracks: [song(3)], trackIds: [{ id: 3 }, { id: 2 }, { id: 1 }] } })
    : response({ code: 200, songs: [song(1), song(2), song(3)], privileges: [] }));
  assert.deepEqual((await plugin.playlist({ id: "9" })).tracks.map((t) => t.id), ["3", "2", "1"]);
});

// Previews and missing authorization must not be represented as full playback.
test("stream rejects previews, unavailable tracks and unexpected download hosts", async () => {
  for (const audio of [
    { id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } },
    { id: 1, url: null, code: 404 },
    { id: 1, url: "https://unexpected.example/song.mp3" },
  ]) {
    const { plugin } = await setup(async () => response({ code: 200, data: [audio] }));
    await assert.rejects(plugin.stream({ id: "1" }), { code: "unavailable" });
  }
});

// Host quality names differ from NetEase's; CDN requests must never get cookies.
test("stream maps quality and keeps the session away from the CDN", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    assert.equal(data.level, "exhigh");
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    return response({ code: 200, data: [{ id: 1, code: 200, url: "http://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123", type: "mp3", level: "exhigh", size: 100, freeTrialInfo: null }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123");
  assert.equal(audio.quality, "high");
  assert.equal(audio.headers.Cookie, undefined);
});

// A late account response after sign-out must not resurrect persisted credentials.
test("sign-out wins over an in-flight account request", async () => {
  let finish;
  const { plugin, storage } = await setup(() => new Promise((resolve) => { finish = resolve; }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  const pending = plugin.account();
  plugin.signOut();
  finish(response({ code: 200, profile: { userId: 8, nickname: "Fixture" } }));
  await assert.rejects(pending);
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// A QR confirmation persists only accepted session cookies, not response metadata.
test("QR sign-in stores an approved session, restores it, then removes it on sign-out", async () => {
  const { plugin, storage, prompts } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) return response({ code: 803 }, [
      "MUSIC_U=synthetic-session; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Path=/; HttpOnly",
      "__csrf=synthetic-csrf; Path=/", "unrelated=ignored; Path=/",
    ]);
    assert.equal(init.headers.Cookie, "MUSIC_U=synthetic-session; __csrf=synthetic-csrf");
    return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
  });
  assert.equal((await plugin.signIn()).id, "8");
  assert.equal(prompts.some((p) => !!p.qr), true);
  assert.deepEqual(Object.keys(storage.get("session").cookies).sort(), ["MUSIC_U", "__csrf"]);
  assert.equal((await plugin.account()).name, "Fixture");
  plugin.signOut();
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// Expired credentials must lead to a sign-in prompt instead of endless retries.
test("expired session is cleared; guest private actions require sign-in", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 301 }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
  await assert.rejects(plugin.like({ id: "1", on: true }), { code: "signIn" });
  await assert.rejects(plugin.liked({ offset: 0 }), { code: "signIn" });
  assert.deepEqual(await plugin.playlists(), []);
});

// Missing details must still consume a slot in the host's offset-based pages.
test("search and liked keep missing IDs across partial and empty detail pages", async () => {
  const all = Array.from({ length: 60 }, (_, i) => i + 1);
  for (const kind of ["search", "liked"]) {
    for (const missingAll of [false, true]) {
      const offsets = [];
      const { plugin } = await setup(async (url, init) => {
        if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
        if (url.includes("cloudsearch")) {
          const offset = Number(new URL(url).searchParams.get("offset"));
          offsets.push(offset);
          return response({ code: 200, result: { songs: all.slice(offset, offset + 30).map(song), songCount: 60 } });
        }
        const { path, data } = decode(init.body);
        if (path === "/api/song/like/get") return response({ code: 200, ids: all });
        assert.equal(path, "/api/v3/song/detail");
        const ids = JSON.parse(data.c).map(x => x.id);
        const present = ids.filter(id => missingAll ? id > 30 : id !== 1);
        return response({ code: 200, songs: present.map(song), privileges: present.map(id => ({ id, st: 0, pl: 320000 })) });
      }, kind === "liked" ? { cookies: { MUSIC_U: "synthetic-session" }, profile: null } : undefined);
      const page = offset => kind === "search" ? plugin.search({ query: "song", offset }) : plugin.liked({ offset });
      const first = await page(0);
      assert.equal(first.tracks.length, 30);
      assert.equal(first.more, true);
      assert.equal(first.tracks[0].id, "1");
      assert.equal(first.tracks[0].unavailable, true);
      if (kind === "search") assert.equal(first.tracks[0].name, "Song 1");
      if (missingAll) assert.ok(first.tracks.every(track => track.unavailable));
      const second = await page(first.tracks.length);
      assert.equal(second.more, false);
      assert.deepEqual([...first.tracks, ...second.tracks].map(track => track.id), all.map(String));
      if (kind === "search") assert.deepEqual(offsets, [0, 30]);
    }
  }
});

// A successful response can revoke a session through Set-Cookie, not only code 301.
test("server cookie deletion clears persisted state and cannot return after reload", async () => {
  for (const cookie of [
    "MUSIC_U=deleted; Max-Age=0; Path=/",
    "MUSIC_U=deleted; Max-Age=-1; Path=/",
    "MUSIC_U=; Path=/",
    "MUSIC_U=deleted; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]) {
    const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }, [cookie]), {
      cookies: { MUSIC_U: "synthetic-old-session" }, profile: { id: "8", name: "Fixture" },
    });
    await assert.rejects(plugin.home(), { code: "signIn" });
    assert.equal(storage.has("session"), false);
    assert.equal(await plugin.account(), null);
    const restored = await setup(async (_url, init) => {
      assert.equal(init.headers.Cookie, undefined);
      return response({ code: 200, result: [] });
    }, storage.get("session"));
    await restored.plugin.home();
    assert.equal(await restored.plugin.account(), null);
  }
});

// A positive Max-Age overrides Expires and must persist the replacement cookie.
test("normal cookie renewal remains persisted", async () => {
  const { plugin, storage } = await setup(async (url) => response(url.includes("account/get") ? { code: 200, profile: { userId: 8, nickname: "Fixture" } } : { code: 200, result: [] }, [
    "MUSIC_U=synthetic-renewed; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]), { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
  await plugin.home();
  assert.equal(storage.get("session").cookies.MUSIC_U, "synthetic-renewed");
});

// Concurrent requests share a single retry, using the same identity and quality.
test("stream recovers from one 460 without duplicating concurrent requests", async () => {
  for (const code of [460, -460]) {
    const requests = [];
    const { plugin } = await setup(async (_url, init) => {
      requests.push(decode(init.body).data);
      if (requests.length === 1) return response({ code });
      return response({ code: 200, data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", freeTrialInfo: null }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    const [a, b] = await Promise.all([plugin.stream({ id: "1" }), plugin.stream({ id: "1" })]);
    assert.deepEqual(a, b);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].header.deviceId, requests[1].header.deviceId);
    assert.equal(requests[0].header.MUSIC_U, requests[1].header.MUSIC_U);
    assert.equal(requests[0].level, requests[1].level);
  }
});

// Persistent rejection stops after two attempts, and the failed promise isn't cached.
test("stream bounds persistent 460 retries and releases the in-flight entry", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => {
    calls++;
    if (calls <= 2) return response({ code: -460 });
    return response({ code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: null }] });
  });
  await assert.rejects(plugin.stream({ id: "1" }), { neteaseCode: -460 });
  assert.equal(calls, 2);
  assert.equal((await plugin.stream({ id: "1" })).type, "mp3");
  assert.equal(calls, 3);
});

// Signing out during backoff must prevent the retry from using another session.
test("sign-out cancels a scheduled playback retry", async (t) => {
  const timer = globalThis.setTimeout;
  let wake;
  let scheduled;
  const queued = new Promise(resolve => { scheduled = resolve; });
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 1000) { wake = fn; scheduled(); return 0; }
    return timer(fn, ms, ...args);
  });
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: -460 }); });
  const playing = plugin.stream({ id: "1" });
  await queued;
  plugin.signOut();
  wake();
  await assert.rejects(playing, /账号状态已改变/);
  assert.equal(calls, 1);
});

// The retry must not turn permission errors or previews into playback successes.
test("stream does not retry expired authentication or trial audio", async () => {
  for (const body of [
    { code: 301 },
    { code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } }] },
  ]) {
    let calls = 0;
    const { plugin } = await setup(async () => { calls++; return response(body); });
    await assert.rejects(plugin.stream({ id: "1" }));
    assert.equal(calls, 1);
  }
});

// Personal recommendations require a real session before making their requests.
test("guests can discover entries but private recommendations ask for sign-in", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: 200, result: [] }); });
  const home = await plugin.home();
  assert.ok(home.sections.some(section => section.morePage === "daily"));
  const stations = await plugin.stations();
  assert.equal(stations.length, 3);
  assert.ok(stations.every(station => station.description.includes("个性化服务")));
  for (const page of ["daily", "radar", "recommendations"]) await assert.rejects(plugin.browse({ page }), { code: "signIn" });
  await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
  assert.equal(calls, 1);
});

// Daily songs and each FM mode use their own endpoint and account-aware details.
test("daily, radar, personalized playlists and continuous FM map to host capabilities", async () => {
  const modes = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("playlist/detail")) {
      assert.equal(new URL(url).searchParams.get("id"), "3136952023");
      assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
      return response({ code: 200, playlist: { id: 3136952023, name: "Fixture Radar", trackCount: 2, trackIds: [{ id: 2 }, { id: 1 }] } });
    }
    if (url.includes("recommend/songs")) return response({ code: 200, data: { dailySongs: [song(2), song(1)] } });
    if (url.includes("recommend/resource")) return response({ code: 200, recommend: [{ id: 9, name: "Fixture Radar", trackCount: 2 }] });
    const { path, data } = decode(init.body);
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    if (path === "/api/v1/radio/get") {
      modes.push(data.mode);
      assert.equal(data.limit, 3);
      return response({ code: 200, data: [song(2), song(1)] });
    }
    assert.equal(path, "/api/v3/song/detail");
    return response({ code: 200, songs: [song(1), song(2)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 320000 }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const daily = await plugin.browse({ page: "daily" });
  assert.deepEqual(daily.sections[0].tracks.map(track => track.id), ["2", "1"]);
  assert.ok(daily.sections[0].tracks.every(track => !track.unavailable));
  const radar = await plugin.browse({ page: "radar" });
  assert.deepEqual(radar.sections[0].tracks.map(track => track.id), ["2", "1"]);
  const lists = await plugin.browse({ page: "recommendations" });
  assert.equal(lists.sections[0].playlists[0].id, "9");
  for (const id of ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]) {
    assert.deepEqual((await plugin.stationNext({ id })).map(track => track.id), ["2", "1"]);
  }
  assert.deepEqual(modes, ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]);
  await assert.rejects(plugin.stationNext({ id: "unknown" }), { code: "unsupported" });
});

test("disabled personalization explains an empty radio batch and permits recovery", async () => {
  for (const mode of ["DEFAULT", "FAMILIAR", "EXPLORE"]) {
    let radioCalls = 0;
    let detailCalls = 0;
    let settingsCalls = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) {
        settingsCalls++;
        assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
        return response({ code: 200, setting: { personalServiceSetting: 2 } });
      }
      const { path, data } = decode(init.body);
      if (path === "/api/v1/radio/get") {
        assert.equal(data.mode, mode);
        radioCalls++;
        return response({ code: 200, data: radioCalls === 1 ? [] : [song(1)] });
      }
      assert.equal(path, "/api/v3/song/detail");
      detailCalls++;
      return response({ code: 200, songs: [song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: mode }), error => {
      assert.equal(error.code, "unavailable");
      assert.match(error.message, /个性化服务/);
      return true;
    });
    assert.equal(radioCalls, 1);
    assert.equal(detailCalls, 0);
    assert.equal(settingsCalls, 1);
    assert.notEqual(await plugin.account(), null);
    assert.deepEqual((await plugin.stationNext({ id: mode })).map(track => track.id), ["1"]);
    assert.equal(radioCalls, 2);
    assert.equal(detailCalls, 1);
    assert.equal(settingsCalls, 1);
  }
});

test("other empty radio batches remain retryable when the setting is enabled or unknown", async () => {
  for (const preferences of [
    { code: 200, setting: { personalServiceSetting: 0 } },
    { code: 200, setting: {} },
    { code: 500 },
  ]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response(preferences);
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response({ code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.stationNext({ id: "DEFAULT" }), []);
    assert.notEqual(await plugin.account(), null);
  }
});

test("radio and diagnostic authentication failures keep their sign-in error", async () => {
  for (const failingEndpoint of ["radio", "settings"]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response({ code: 301 });
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response(failingEndpoint === "radio" ? { code: 301 } : { code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
    assert.equal(await plugin.account(), null);
  }
});

// The host must recognize NetEase's built-in liked playlist without losing ownership.
test("fixed playlist mapping preserves ownership across lists and detail", async () => {
  const fixtures = [
    { id: 21, specialType: 5, creator: { userId: 7 }, expectedFixed: true, expectedMine: true },
    { id: 22, specialType: "5", creator: { userId: 8 }, subscribed: true, expectedFixed: true, expectedMine: false },
    { id: 23, specialType: 0, creator: { userId: 7 }, expectedFixed: false, expectedMine: true },
    { id: 24, creator: { userId: 8 }, subscribed: true, expectedFixed: false, expectedMine: false },
  ];
  const { plugin } = await setup(async (url) => {
    if (url.includes("nuser/account/get")) return response({ code: 200, profile: { userId: 7, nickname: "Fixture" } });
    if (url.includes("user/playlist")) return response({ code: 200, playlist: fixtures, more: false });
    if (url.includes("playlist/detail")) {
      const id = Number(new URL(url).searchParams.get("id"));
      return response({ code: 200, playlist: { ...fixtures.find(p => p.id === id), trackIds: [] } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: { id: "7", name: "Fixture" } });
  const lists = await plugin.playlists();
  assert.equal(lists.length, fixtures.length);
  for (const [i, source] of fixtures.entries()) {
    for (const mapped of [lists[i], await plugin.playlist({ id: String(source.id) })]) {
      assert.equal(mapped.fixed, source.expectedFixed, `fixed for ${source.id}`);
      assert.equal(mapped.mine, source.expectedMine, `mine for ${source.id}`);
      assert.equal(mapped.saved, !!source.subscribed, `saved for ${source.id}`);
    }
  }
});

// Word-timed lyrics come only from the desktop endpoint, and only signed in.
test("lyrics return word-timed lines for a signed-in listener without touching the web endpoint", async () => {
  let sawWeb = false;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, "synthetic-session");
      return response({
        code: 200,
        lrc: { lyric: "[00:01.00]hello world" },
        tlyric: { lyric: "[00:01.00]你好世界" },
        yrc: { lyric: "[1000,3000](1000,500,0)he(1500,500,0)llo(2000,1000,0) world" },
        ytlrc: { lyric: "[00:01.000]你好，世界" },
      });
    }
    sawWeb = true;
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(sawWeb, false);
  const [line] = result.lines;
  assert.equal(line.start, 1000);
  assert.equal(line.end, 4000);
  assert.equal(line.text, "hello world");
  assert.equal(line.translation, "你好，世界");
  assert.deepEqual(line.words.map((word) => [word.start, word.end, word.text]), [
    [1000, 1500, "he"], [1500, 2000, "llo"], [2000, 3000, " world"],
  ]);
});

// No yrc in the answer, plain LRC stands, still without the web round trip.
test("lyrics fall back to the desktop endpoint's plain LRC when it has no yrc", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { path } = decode(init.body);
    assert.equal(path, "/api/song/lyric/v1");
    return response({ code: 200, lrc: { lyric: "[00:01.00]plain" }, tlyric: { lyric: "[00:01.00]纯文本" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lines, undefined);
  assert.equal(result.lrc, "[00:01.00]plain");
  assert.equal(result.translation, "[00:01.00]纯文本");
});

// Signed out, the web endpoint answers and the desktop one stays fallback.
test("lyrics ask the web endpoint first when signed out, then the desktop endpoint if empty", async () => {
  const web = { lrc: { lyric: "[00:01.00]web line" }, tlyric: { lyric: "[00:01.00]网页歌词" } };
  const { plugin } = await setup(async (url) => {
    assert.ok(!url.includes("/eapi/"));
    return response({ code: 200, ...web });
  });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lrc, "[00:01.00]web line");
  assert.equal(result.translation, "[00:01.00]网页歌词");

  const { plugin: fallback } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, undefined);
      return response({ code: 200, lrc: { lyric: "[00:02.00]desktop line" }, tlyric: { lyric: "[00:02.00]桌面歌词" } });
    }
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  });
  const empty = await fallback.lyrics({ id: "1" });
  assert.equal(empty.lrc, "[00:02.00]desktop line");
});

// A desktop service failure must not hide usable web lyrics.
test("lyrics regression: desktop non-auth failure falls back to web", async () => {
  for (const failure of ["network", "business"]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      calls.push(url.includes("/eapi/") ? "desktop" : "web");
      if (url.includes("/eapi/")) {
        if (failure === "network") throw new Error("synthetic transport failure");
        return response({ code: 500 });
      }
      return response({ code: 200, lrc: { lyric: "[00:01.00]web original" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.lyrics({ id: "1" }), { lrc: "[00:01.00]web original", translation: "[00:01.00]网页翻译" });
    assert.deepEqual(calls, ["desktop", "web"]);
  }
});

// Web translation can be present even when only desktop has original lyrics.
test("lyrics regression: preserves web translation with desktop original", async () => {
  for (const yrc of [undefined, { lyric: "[1000,1000](1000,1000,0)original" }]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      const desktop = url.includes("/eapi/");
      calls.push(desktop ? "desktop" : "web");
      return response(desktop
        ? { code: 200, lrc: { lyric: "[00:01.00]original" }, yrc }
        : { code: 200, lrc: { lyric: "" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    });
    const answer = await plugin.lyrics({ id: "1" });
    assert.equal(answer.lrc, "[00:01.00]original");
    assert.equal(answer.translation, "[00:01.00]网页翻译");
    if (yrc) assert.equal(answer.lines[0].translation, "网页翻译");
    assert.deepEqual(calls, ["web", "desktop"]);
  }
});

test("lyrics fallback never hides expired authentication or retries failed desktop", async () => {
  for (const code of [301, 500]) {
    let calls = 0;
    const { plugin } = await setup(async (url) => {
      calls++;
      return response(url.includes("/eapi/") ? { code } : { code: 200, lrc: { lyric: "" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    await assert.rejects(plugin.lyrics({ id: "1" }), code === 301 ? { code: "signIn" } : /500/);
    assert.equal(calls, code === 301 ? 1 : 2);
  }
});

// One overlapping page must not discard later subscriptions; repeated nonprogress stays bounded.
test("podcast pagination advances past one duplicate page but rejects a stalled feed", async () => {
  for (const stalled of [false, true]) {
    const offsets = [];
    const { plugin } = await setup(async (url) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      offsets.push(Number(new URL(url).searchParams.get('offset')));
      const i = offsets.length - 1;
      return response({ code: 200, djRadios: [{ id: !stalled && i === 2 ? 2 : 1 }], hasMore: stalled || i < 2 });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    if (stalled) {
      await assert.rejects(plugin.shows(), /完整的播客订阅列表/);
      assert.deepEqual(offsets, [0, 1, 2, 0]);
    } else {
      assert.deepEqual((await plugin.shows()).map(x => x.id), ['1', '2']);
      assert.deepEqual(offsets, [0, 1, 2]);
    }
  }
});

// A response started before a successful like/unlike must not restore the old cache.
test("late liked-list reads cannot overwrite a successful like or unlike", async () => {
  for (const on of [true, false]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    let reads = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      const { path } = decode(init.body);
      if (path === '/api/radio/like') return response({ code: 200 });
      assert.equal(path, '/api/song/like/get');
      reads++;
      if (reads === 1) {
        started();
        return new Promise(resolve => { release = () => resolve(response({ code: 200, ids: on ? [] : [1] })); });
      }
      return response({ code: 200, ids: on ? [1] : [] });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    const pending = plugin.isLiked({ ids: ['1'] });
    await ready;
    await plugin.like({ id: '1', on });
    release();
    await assert.rejects(pending, /喜欢状态已更新/);
    assert.deepEqual(await plugin.isLiked({ ids: ['1'] }), { '1': on });
    assert.equal(reads, 2);
  }
});

test("cloud pages preserve private tracks without public detail lookup", async () => {
  const offsets = [];
  const { plugin } = await setup(async (url) => {
    if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
    assert.ok(url.includes('/api/v1/cloud/get'));
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,data:[{songId:101+offset,songName:'Private',simpleSong:{id:101+offset,fee:1,ar:[],al:{}}}],hasMore:offset===0});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  const first=await plugin.browse({page:'cloud:0'});
  assert.equal(first.sections[0].tracks[0].id,'101');
  assert.equal(first.sections[0].tracks[0].unavailable,false);
  assert.equal(first.sections[0].morePage,'cloud:1');
  assert.equal((await plugin.browse({page:'cloud:1'})).sections[0].morePage,'');
  assert.deepEqual(offsets,[0,1]);
});

test("weekly and all-time records use distinct server types and retain rank order", async () => {
  const types=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('account/get'))return response({code:200,profile:{userId:8,nickname:'Fixture'}});
    const type=Number(new URL(url).searchParams.get('type'));types.push(type);
    return response({code:200,[type===1?'weekData':'allData']:[{song:song(2)},{song:song(1)}]});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  for(const page of ['record:week','record:all'])assert.deepEqual((await plugin.browse({page})).sections[0].tracks.map(t=>t.id),['2','1']);
  assert.deepEqual(types,[1,0]);
});

test("hot comments and chronological pagination never skip or duplicate comments", async () => {
  const item=id=>({commentId:id,content:`C${id}`,likedCount:id,user:{}});
  const offsets=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('/hotcomments/'))return response({code:200,hotComments:Array.from({length:20},(_,i)=>item(i+1))});
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,comments:Array.from({length:Math.min(30,65-offset)},(_,i)=>item(offset+i+1)),total:65,more:offset+30<65});
  });
  const a=await plugin.comments({trackId:'1'});
  const [b,again]=await Promise.all([plugin.comments({trackId:'1',offset:30}),plugin.comments({trackId:'1',offset:30})]);
  const c=await plugin.comments({trackId:'1',offset:60});
  assert.deepEqual(a.comments.slice(0,20).map(x=>x.id),Array.from({length:20},(_,i)=>String(20-i)));
  assert.deepEqual(b.comments,again.comments);
  const ids=[...a.comments,...b.comments,...c.comments].map(x=>x.id);
  assert.equal(ids.length,65);assert.equal(new Set(ids).size,65);
  assert.deepEqual(offsets,[0,30,60]);assert.equal(c.more,false);
});

test("stream accepts supported AAC containers but still rejects trials", async () => {
  for(const type of ['m4a','mp4','aac']){
    const {plugin}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:null}]}));
    assert.equal((await plugin.stream({id:'1'})).type,type);
    const {plugin:trial}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:{start:0,end:30}}]}));
    await assert.rejects(trial.stream({id:'1'}),{code:'unavailable'});
  }
});

test("cloud and records require login and reject missing list payloads", async()=>{
 const {plugin:guest}=await setup(async()=>{throw Error('unexpected guest request');});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(guest.browse({page}),{code:'signIn'});
 const {plugin}=await setup(async url=>response(url.includes('account/get')?{code:200,profile:{userId:8,nickname:'Fixture'}}:{code:200}),{cookies:{MUSIC_U:'synthetic-session'},profile:null});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(plugin.browse({page}),/未返回有效/);
});

// A non-JSON server response is different from failure to connect; neither may expose its contents.
test("request diagnostics distinguish unreadable responses from network errors without leaking data", async()=>{
 const secret='synthetic-private-response';
 const {plugin}=await setup(async()=>({ok:true,status:200,json:async()=>{throw new SyntaxError(secret);},headers:{getSetCookie:()=>[]}}));
 await assert.rejects(plugin.search({query:'fixture'}),e=>e.message.includes('响应无法解析')&&!e.message.includes(secret)&&!e.message.includes('代理'));
 const {plugin:network}=await setup(async()=>{throw new Error(secret);});
 await assert.rejects(network.search({query:'fixture'}),e=>e.message.includes('网络')&&!e.message.includes(secret));
 const {plugin:http}=await setup(async()=>({ok:false,status:503}));
 await assert.rejects(http.search({query:'fixture'}),/HTTP 503/);
});

// The final retry must retain the exact refusal code for safe diagnostics.
test("persistent 460 diagnostics retain the sign of the service code", async()=>{
 const {plugin}=await setup(async()=>response({code:-460}));
 await assert.rejects(plugin.stream({id:'1'}),e=>e.neteaseCode===-460&&e.message.startsWith('[-460]'));
});

test("comment retry keeps its server cursor and a repeated page is bounded", async()=>{
 const item=id=>({commentId:id,content:`C${id}`,user:{}});
 let failed=false;const offsets=[];
 const {plugin}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
  if(offset===30&&!failed){failed=true;throw Error('synthetic transport failure');}
  return response({code:200,comments:Array.from({length:30},(_,i)=>item(offset+i+1)),total:60,more:offset===0});
 });
 const first=await plugin.comments({trackId:'1'});
 await assert.rejects(plugin.comments({trackId:'1',offset:30}));
 const second=await plugin.comments({trackId:'1',offset:30});
 assert.equal(new Set([...first.comments,...second.comments].map(c=>c.id)).size,60);
 assert.deepEqual(offsets,[0,30,30]);
 let calls=0;
 const {plugin:stalled}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  calls++;return response({code:200,comments:[item(1)],total:100,more:true});
 });
 await assert.rejects(stalled.comments({trackId:'1'}),/完整的评论列表/);
 assert.equal(calls,3);
});

// Requests started while a QR login is pending still belong to the old account.
test("QR account switch rejects old likes and playlists still in flight", async () => {
  for (const kind of ["likes", "playlists"]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
      if (url.includes("qrcode/client/login")) return response({ code: 803 }, ["MUSIC_U=synthetic-new; Path=/"]);
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: init.headers.Cookie.includes("synthetic-new") ? 9 : 8, nickname: "Fixture" } });
      started();
      await gate;
      return response(kind === "likes" ? { code: 200, ids: [1] } : { code: 200, playlist: [{ id: 1, name: "Old account" }], more: false });
    }, { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
    await plugin.account();
    const login = plugin.signIn();
    const oldRequest = kind === "likes" ? plugin.isLiked({ ids: ["1"] }) : plugin.playlists();
    await ready;
    assert.equal((await login).id, "9");
    const rejected = assert.rejects(oldRequest, /账号状态已改变/);
    release();
    await rejected;
    assert.equal((await plugin.account()).id, "9");
  }
});

// The live endpoint can accept offset while repeating the same first page.
test("podcast repeated offsets recover only with a complete bounded prefix", async () => {
  for (const capped of [false, true]) {
    const calls=[];
    const all=Array.from({length:250},(_,i)=>({id:i+1,name:`Show ${i+1}`}));
    const {plugin}=await setup(async url=>{
      if(url.includes('account/get'))return response({code:200,profile:{userId:8}});
      const q=new URL(url).searchParams;
      const limit=Number(q.get('limit'));calls.push(limit);
      const items=all.slice(0,capped?100:limit);
      return response({code:200,djRadios:items,hasMore:items.length<all.length});
    },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
    if(capped)await assert.rejects(plugin.shows(),/完整的播客订阅列表/);
    else assert.deepEqual((await plugin.shows()).map(s=>s.id),all.map(s=>String(s.id)));
    assert.ok(calls.length<=8);
    assert.ok(calls.every(limit=>limit<=2000));
  }
});

// The session can change after request() validates it but before its caller resumes.
test("stream completion rejects a sign-out queued while persisting its response", async () => {
  const {plugin,storage}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]}),{cookies:{MUSIC_U:'synthetic'},profile:null});
  const persist=host.storage.set;
  host.storage.set=(key,value)=>{persist(key,value);if(key==='session')queueMicrotask(()=>plugin.signOut());};
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  for(const outcome of await Promise.allSettled(pending)){
    assert.equal(outcome.status,'rejected');
    assert.match(outcome.reason.message,/账号状态已改变/);
  }
  assert.equal(storage.has('session'),false);
});

test("concurrent stream failures are shared and a later request starts fresh", async()=>{
  let calls=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const {plugin}=await setup(async()=>{
    calls++;
    if(calls===1){await gate;throw Error('synthetic transport failure');}
    return response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]});
  });
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  release();
  const outcomes=await Promise.allSettled(pending);
  assert.equal(calls,1);
  assert.ok(outcomes.every(x=>x.status==='rejected'));
  assert.equal(outcomes[0].reason,outcomes[1].reason);
  assert.ok((await plugin.stream({id:'1'})).url);
  assert.equal(calls,2);
});

test("eapi requests pair the desktop User-Agent with the PC payload and host", async () => {
  let seenUrl = "";
  let seenHeaders = {};
  let seenPayload = null;
  const { plugin } = await setup(async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    seenPayload = decode(init.body);
    return response({
      code: 200,
      data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", level: "exhigh" }],
    });
  });
  await plugin.stream({ id: "1" });
  assert.ok(seenUrl.startsWith("https://interfacepc.music.163.com/eapi/"));
  assert.equal(seenPayload.data.header.os, "pc");
  assert.ok(seenHeaders["User-Agent"].includes("Windows NT 10.0"));
  assert.ok(seenHeaders["User-Agent"].includes(`NeteaseMusicDesktop/${seenPayload.data.header.appver}`));
  assert.ok(!seenHeaders["User-Agent"].includes("iPhone"));
});

// App switching on iOS can drop the poll connection after QR approval.
test("QR login recovers poll and profile disconnects with the same QR and pending cookies", async (t) => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms <= 1500 ? 0 : ms, ...args));
  let keys = 0, polls = 0, profiles = 0;
  const { plugin, storage, prompts } = await setup(async (url, init) => {
    if (url.includes("unikey")) {
      keys++;
      return response({ code: 200, unikey: "synthetic-same-qr" });
    }
    if (url.includes("qrcode/client/login")) {
      const { data } = decode(init.body);
      assert.equal(data.key, "synthetic-same-qr");
      polls++;
      if (polls === 1) return response({ code: 802 }, ["NMTID=synthetic-pending; Path=/"]);
      assert.equal(data.header.NMTID, "synthetic-pending");
      if (polls === 2) throw new TypeError("synthetic connection lost -1005");
      return response({ code: 803 }, ["MUSIC_U=synthetic-approved; Path=/"]);
    }
    profiles++;
    assert.equal(init.headers.Cookie, "MUSIC_U=synthetic-approved; NMTID=synthetic-pending");
    if (profiles === 1) throw new TypeError("synthetic profile connection lost -1005");
    return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
  });
  assert.equal((await plugin.signIn()).id, "8");
  assert.deepEqual([keys, polls, profiles], [1, 3, 2]);
  assert.equal(new Set(prompts.filter(p => p.qr).map(p => p.qr)).size, 1);
  assert.equal(prompts.filter(p => p.text.includes("正在恢复登录")).length, 2);
  assert.equal(storage.get("session").cookies.MUSIC_U, "synthetic-approved");
});

test("QR login limits transport retries and leaves the previous session intact", async (t) => {
  const timer = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms < 12000) delays.push(ms);
    return timer(fn, ms <= 1500 ? 0 : ms, ...args);
  });
  let polls = 0;
  const { plugin, storage } = await setup(async url => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    polls++;
    throw new TypeError("synthetic secret must not reach error");
  }, { cookies: { MUSIC_U: "synthetic-old" }, profile: { id: "7" } });
  await assert.rejects(plugin.signIn(), e => e.code === "network" && !e.message.includes("synthetic"));
  assert.equal(polls, 3);
  assert.deepEqual(delays, [1500, 500, 1500]);
  assert.equal(storage.get("session").cookies.MUSIC_U, "synthetic-old");
});

test("QR login retries a transport timeout without regenerating its QR", async (t) => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms <= 1500 || ms === 12000 ? 0 : ms, ...args));
  let polls = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) {
      polls++;
      if (polls === 1) return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      return response({ code: 803 }, ["MUSIC_U=synthetic-approved; Path=/"]);
    }
    return response({ code: 200, profile: { userId: 8 } });
  });
  assert.equal((await plugin.signIn()).id, "8");
  assert.equal(polls, 2);
});

test("sign-out or a login deadline during backoff prevents another QR request", async (t) => {
  const timer = globalThis.setTimeout;
  for (const action of ["signOut", "deadline"]) {
    let wake, queued;
    const backoff = new Promise(resolve => { queued = resolve; });
    t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
      if (ms === 500) { wake = fn; queued(); return 0; }
      return timer(fn, ms === 1500 ? 0 : ms, ...args);
    });
    let polls = 0;
    const { plugin, storage } = await setup(async url => {
      if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
      polls++;
      throw new TypeError("synthetic disconnect");
    });
    const login = plugin.signIn();
    const rejected = assert.rejects(login, /登录已取消或超时/);
    await backoff;
    if (action === "signOut") plugin.signOut();
    else {
      const later = Date.now() + 180001;
      t.mock.method(Date, "now", () => later);
    }
    wake();
    await rejected;
    assert.equal(polls, 1);
    assert.equal(storage.has("session"), false);
    t.mock.restoreAll();
  }
});

test("QR login does not retry HTTP errors, malformed data, refusals or expired QR", async (t) => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 1500 ? 0 : ms, ...args));
  for (const result of [
    { ok: false, status: 503 },
    { ...response({}), json: async () => { throw new SyntaxError("private response"); } },
    response({ code: -460 }), response({ code: 800 }), response({ code: 401 }),
  ]) {
    let polls = 0;
    const { plugin } = await setup(async url => {
      if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
      polls++;
      return result;
    });
    await assert.rejects(plugin.signIn());
    assert.equal(polls, 1);
  }
});

test("transport errors do not replay account mutations", async () => {
  let writes = 0;
  const { plugin } = await setup(async url => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    writes++;
    throw new TypeError("synthetic disconnect after write");
  }, { cookies: { MUSIC_U: "synthetic-approved" }, profile: null });
  await assert.rejects(plugin.like({ id: "1", on: true }), { code: "network" });
  assert.equal(writes, 1);
});


test("home shelves use their own real resources and keep independent failures", async () => {
  for (const weeklyFails of [false, true]) {
    const cover = "https://p1.music.126.net/real-song.jpg";
    const resource = { ...song(1), al: { id: 6, name: "Album", picUrl: cover } };
    const calls = [];
    const { plugin } = await setup(async (address, init) => {
      const url = new URL(address);
      calls.push(url.pathname);
      if (url.pathname === "/api/personalized/playlist") return response({ code: 200, result: [{ id: 90, name: "Public", picUrl: "https://p1.music.126.net/public.jpg" }] });
      if (url.pathname === "/api/nuser/account/get") return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.pathname === "/api/user/playlist") return response({ code: 200, playlist: [{ id: 9, name: "Mine", coverImgUrl: "https://p1.music.126.net/mine.jpg" }], more: false });
      if (url.pathname === "/api/v1/play/record") {
        if (weeklyFails) throw new Error("temporary offline");
        return response({ code: 200, weekData: [{ song: resource }] });
      }
      if (url.pathname === "/api/v1/cloud/get") return response({ code: 200, data: [{ songId: 1, songName: "Cloud", simpleSong: resource }], hasMore: false });
      if (url.pathname === "/api/v3/discovery/recommend/songs") return response({ code: 200, data: { dailySongs: [resource] } });
      if (url.pathname === "/api/v1/discovery/recommend/resource") return response({ code: 200, recommend: [] });
      if (url.pathname === "/api/v6/playlist/detail") return response({ code: 200, playlist: { id: 3136952023, name: "Radar", trackCount: 1, trackIds: [{ id: 1 }] } });
      const { path } = decode(init.body);
      if (path === "/api/song/like/get") return response({ code: 200, ids: [1] });
      assert.equal(path, "/api/v3/song/detail");
      return response({ code: 200, songs: [resource] });
    }, { cookies: { MUSIC_U: "synthetic" }, profile: { id: "8", name: "Fixture" } });
    const home = await plugin.home();
    assert.deepEqual(home.sections.slice(0, 4).map(section => section.title), ["平台歌单", "喜欢的音乐", "最近一周", "音乐云盘"]);
    assert.equal(home.sections[0].playlists[0].imageUrl.split("?")[0], "https://p1.music.126.net/mine.jpg");
    assert.equal(home.sections[1].tracks[0].album.imageUrl.split("?")[0], cover);
    assert.equal(home.sections[3].tracks[0].album.imageUrl.split("?")[0], cover);
    assert.equal(home.sections[2].morePage, "record:week");
    if (weeklyFails) assert.match(home.sections[2].empty, /加载失败/);
    else assert.equal(home.sections[2].tracks[0].album.imageUrl.split("?")[0], cover);
    assert.equal(home.sections.filter(section => section.title === "私人漫游").length, 1);
    assert.equal(home.sections.filter(section => section.title === "为你推荐").length, 1);
    assert.equal(calls.filter(path => path === "/api/v1/play/record").length, 1);
    assert.equal((await plugin.browse({ page: "my-playlists" })).sections[0].playlists[0].id, "9");
    assert.equal((await plugin.browse({ page: "my-liked" })).sections[0].tracks[0].id, "1");
  }
});

test('artist profile and hot songs remain available when the optional album catalog fails', async () => {
  const { plugin } = await setup(async address => {
    const url = new URL(address);
    if (url.pathname === '/api/v1/artist/5') return response({ code: 200, artist: { id: 5, name: 'Artist', briefDesc: 'Introduction' }, hotSongs: [] });
    assert.equal(url.pathname, '/api/artist/albums/5');
    return response({ code: 500 });
  });
  const result = await plugin.artist({ id: '5' });
  assert.equal(result.artist.id, '5'); assert.equal(result.artist.name, 'Artist'); assert.deepEqual(result.albums, []);
});

test('playlist mutations validate ownership and use private creation without mutation retries', async () => {
  const calls=[];
  const {plugin}=await setup(async(address,init)=>{
    const url=new URL(address);
    if(url.pathname==='/api/nuser/account/get')return response({code:200,profile:{userId:42,nickname:'Fixture'}});
    if(url.pathname==='/api/v6/playlist/detail')return response({code:200,playlist:{id:8,creator:{userId:42}}});
    const {path,data}=decode(init.body);calls.push({path,data});
    if(path==='/api/playlist/create')return response({code:200,playlist:{id:8,name:data.name,creator:{userId:42}}});
    return response({code:200});
  },{cookies:{MUSIC_U:'synthetic'}});
  assert.equal((await plugin.createPlaylist({name:' Isolated test '})).id,'8');
  await plugin.renamePlaylist({id:'8',name:'Renamed'});
  await plugin.deletePlaylist({id:'8'});
  assert.deepEqual(calls.map(x=>x.path),['/api/playlist/create','/api/playlist/update/name','/api/playlist/remove']);
  assert.equal(calls[0].data.privacy,'10');
  assert.equal(calls[1].data.name,'Renamed');
  assert.equal(calls[2].data.ids,'[8]');
  await assert.rejects(plugin.createPlaylist({name:' '}));
  await assert.rejects(plugin.renamePlaylist({id:'8',name:'x\n'}));
  assert.equal(calls.length,3);
});

test('playlist mutations reject foreign/fixed playlists and never retry uncertain writes', async()=>{
  for(const playlist of [{id:8,creator:{userId:99}},{id:8,creator:{userId:42},specialType:5}]){
    let writes=0;
    const {plugin}=await setup(async(address)=>{
      const path=new URL(address).pathname;
      if(path==='/api/nuser/account/get')return response({code:200,profile:{userId:42}});
      if(path==='/api/v6/playlist/detail')return response({code:200,playlist});
      writes++;return response({code:200});
    },{cookies:{MUSIC_U:'synthetic'}});
    await assert.rejects(plugin.renamePlaylist({id:'8',name:'No'}),{code:'unavailable'});
    await assert.rejects(plugin.deletePlaylist({id:'8'}),{code:'unavailable'});
    assert.equal(writes,0);
  }
  let writes=0;
  const {plugin}=await setup(async(address)=>{
    if(new URL(address).pathname==='/api/nuser/account/get')return response({code:200,profile:{userId:42}});
    writes++;throw new Error('uncertain transport');
  },{cookies:{MUSIC_U:'synthetic'}});
  await assert.rejects(plugin.createPlaylist({name:'No automatic retry'}),{code:'network'});
  assert.equal(writes,1);
});

test('partial create response resolves returned ID once without recreating',async()=>{
  let writes=0,reads=0;
  const {plugin}=await setup(async(address,init)=>{
    const path=new URL(address).pathname;
    if(path==='/api/nuser/account/get')return response({code:200,profile:{userId:42}});
    if(path==='/api/v6/playlist/detail'){reads++;return response({code:200,playlist:{id:8,name:'Private',creator:{userId:42}}});}
    writes++;assert.equal(decode(init.body).path,'/api/playlist/create');return response({code:200,playlist:{id:8}});
  },{cookies:{MUSIC_U:'synthetic'}});
  const made=await plugin.createPlaylist({name:'Private'});
  assert.equal(made.id,'8');assert.equal(made.mine,true);assert.equal(writes,1);assert.equal(reads,1);
});

test('explicit isolated web sign-in validates platform account and stores only declared cookies',async()=>{
 const {plugin,storage}=await setup(async(address,init)=>{
  assert.equal(new URL(address).pathname,'/api/nuser/account/get');
  assert.equal(init.headers.Cookie,'MUSIC_U=web-synthetic; __csrf=csrf');
  return response({code:200,profile:{userId:42,nickname:'WebFixture'}});
 });
 host.setting=()=> 'web';
 host.webSignIn=async options=>{assert.deepEqual(options.until,['MUSIC_U']);assert.equal(options.cookiesOf,'https://music.163.com');return {cookie:'MUSIC_U=web-synthetic; __csrf=csrf; unknown=excluded'};};
 assert.equal((await plugin.signIn()).id,'42');
 assert.deepEqual(storage.get('session').cookies,{MUSIC_U:'web-synthetic',__csrf:'csrf'});
});
test('canceled or failed web sign-in leaves original account data untouched',async()=>{
 let finish;
 const old={cookies:{MUSIC_U:'prior'},profile:{id:'7'}};
 const {plugin,storage}=await setup(async()=>response({code:200,profile:{userId:42}}),old);
 host.setting=()=> 'web';host.webSignIn=()=>new Promise(resolve=>{finish=resolve;});
 const pending=plugin.signIn();plugin.cancelSignIn();finish({cookie:'MUSIC_U=late'});
 await assert.rejects(pending,/取消|替换/);assert.deepEqual(storage.get('session'),old);
 host.webSignIn=async()=>{throw new Error('user canceled');};
 await assert.rejects(plugin.signIn(),/user canceled/);assert.deepEqual(storage.get('session'),old);
});
