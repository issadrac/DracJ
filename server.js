// server.js
require('dotenv').config(); // This loads the variables from .env
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors()); // Allows your frontend to talk to this server
app.use(express.json());
app.use(express.static(require("path").join(__dirname, "public")));

const API_KEY = process.env.YOUTUBE_API_KEY; // The key stays on the server!
const DURATION_TOLERANCE_SECONDS = 10;
const TRACK_CACHE_FILE = path.join(__dirname, "youtube-track-cache.json");
const MATCH_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FAILED_MATCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const trackCache = loadTrackCache();
const ANALYTICS_FILE = path.join(__dirname, "dracj-analytics.json");
const ANALYTICS_CSV_FILE = path.join(__dirname, "dracj-analytics.csv");
const analytics = loadAnalytics();

function loadAnalytics() {
    try {
        const saved = JSON.parse(fs.readFileSync(ANALYTICS_FILE, "utf8"));
        return saved && typeof saved === "object" && saved.users
            ? saved
            : { users: {} };
    } catch {
        return { users: {} };
    }
}

function saveAnalytics() {
    fs.writeFileSync(ANALYTICS_FILE, JSON.stringify(analytics, null, 2));
    saveAnalyticsCsv();
}

function csvValue(value) {
    const text = String(value ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function getAnalyticsCsv() {
    const headers = [
        "userId",
        "firstSeen",
        "lastSeen",
        "madePlaylist",
        "songsListened",
        "engaged"
    ];
    const rows = Object.values(analytics.users).map((user) => [
        user.userId,
        user.firstSeen,
        user.lastSeen,
        user.madePlaylist,
        user.songsListened,
        user.madePlaylist || user.songsListened > 0
    ]);

    return [headers, ...rows].map((row) => row.map(csvValue).join(",")).join("\r\n") + "\r\n";
}

function saveAnalyticsCsv() {
    fs.writeFileSync(ANALYTICS_CSV_FILE, getAnalyticsCsv());
}

saveAnalyticsCsv();

function getAnalyticsSummary() {
    const users = Object.values(analytics.users);
    const engagedUsers = users.filter((user) => user.madePlaylist || user.songsListened > 0);
    const totalSongsListened = users.reduce((total, user) => total + user.songsListened, 0);

    return {
        totalUsers: users.length,
        engagedUsers: engagedUsers.length,
        totalSongsListened,
        averageSongsListened: users.length
            ? Number((totalSongsListened / users.length).toFixed(1))
            : 0
    };
}

app.get("/api/analytics", (req, res) => {
    res.json(getAnalyticsSummary());
});

app.post("/api/analytics/event", (req, res) => {
    const userId = typeof req.body?.userId === "string"
        ? req.body.userId.trim()
        : "";
    const event = req.body?.event;

    if (!userId || userId.length > 100 || !["session", "playlist-created", "song-listened"].includes(event)) {
        return res.status(400).json({ error: "A valid user ID and analytics event are required." });
    }

    const user = analytics.users[userId] || {
        userId,
        firstSeen: new Date().toISOString(),
        madePlaylist: false,
        songsListened: 0
    };

    user.lastSeen = new Date().toISOString();
    if (event === "playlist-created") user.madePlaylist = true;
    if (event === "song-listened") user.songsListened += 1;
    analytics.users[userId] = user;
    saveAnalytics();

    res.json({ ok: true, summary: getAnalyticsSummary() });
});

// This is your new "Proxy" route
app.get("/api/search", async (req, res) => {
    const query = req.query.q;

    const requestedMax = Number(req.query.maxResults);
    const maxResults = [10, 25, 50].includes(requestedMax)
        ? requestedMax
        : 10;

    const url =
        "https://www.googleapis.com/youtube/v3/search" +
        `?part=snippet&type=video&maxResults=${maxResults}` +
        `&q=${encodeURIComponent(query)}` +
        `&key=${API_KEY}`;

    try {
        const response = await fetch(url);
        const data = await response.json();
        res.status(response.status).json(data);
    } catch (error) {
        res.status(500).json({
            error: "Failed to fetch from YouTube"
        });
    }
});

// Save a user-confirmed import match so future imports reuse the correction.
app.post("/api/import-match", (req, res) => {
    const source = req.body?.source;
    const matched = req.body?.matched;

    if (
        !source ||
        typeof source.title !== "string" ||
        !source.title.trim() ||
        !matched ||
        typeof matched.videoId !== "string" ||
        !/^[a-zA-Z0-9_-]{11}$/.test(matched.videoId)
    ) {
        return res.status(400).json({
            error: "A source track and valid YouTube match are required."
        });
    }

    const cacheKey = createTrackCacheKey(source);
    saveTrackCache(cacheKey, {
        videoId: matched.videoId,
        title: typeof matched.title === "string" && matched.title.trim()
            ? matched.title.trim()
            : source.title.trim(),
        thumbnail: typeof matched.thumbnail === "string"
            ? matched.thumbnail
            : ""
    });

    console.log(
        `[Track search manual match saved] ${source.title} -> ${matched.videoId}`
    );

    return res.json({ ok: true });
});

// Import a public YouTube or Spotify playlist.
app.get("/api/import-playlist", async (req, res) => {
    try {
        const playlistUrl = req.query.url;

        if (isSpotifyPlaylistUrl(playlistUrl)) {
            const spotifyPlaylistId = await resolveSpotifyPlaylistId(playlistUrl);

            if (!spotifyPlaylistId) {
                return res.status(400).json({
                    error: "Please enter a valid Spotify playlist link."
                });
            }

            const importedPlaylist = await importSpotifyPlaylist(
                spotifyPlaylistId
            );

            return res.json(importedPlaylist);
        }

        const playlistId = extractPlaylistId(playlistUrl);

        if (!playlistId) {
            return res.status(400).json({
                error: "Please enter a valid YouTube playlist link."
            });
        }

        // Get the playlist's title
        const detailsUrl =
            "https://www.googleapis.com/youtube/v3/playlists" +
            `?part=snippet&id=${encodeURIComponent(playlistId)}` +
            `&key=${API_KEY}`;

        const detailsResponse = await fetch(detailsUrl);
        const detailsData = await detailsResponse.json();

        if (!detailsResponse.ok || detailsData.error) {
            return res.status(detailsResponse.status || 500).json({
                error:
                    detailsData.error?.message ||
                    "YouTube could not load this playlist."
            });
        }

        if (!detailsData.items?.length) {
            return res.status(404).json({
                error:
                    "Playlist not found. Make sure it exists and is public."
            });
        }

        const playlistTitle =
            detailsData.items[0].snippet.title || "Imported Playlist";

        // YouTube returns a maximum of 50 items per request,
        // so continue requesting pages until they are all loaded.
        const importedItems = [];
        let nextPageToken = "";

        do {
            const itemsUrl =
                "https://www.googleapis.com/youtube/v3/playlistItems" +
                "?part=snippet" +
                `&playlistId=${encodeURIComponent(playlistId)}` +
                "&maxResults=50" +
                `&pageToken=${encodeURIComponent(nextPageToken)}` +
                `&key=${API_KEY}`;

            const itemsResponse = await fetch(itemsUrl);
            const itemsData = await itemsResponse.json();

            if (!itemsResponse.ok || itemsData.error) {
                return res.status(itemsResponse.status || 500).json({
                    error:
                        itemsData.error?.message ||
                        "YouTube could not load the playlist songs."
                });
            }

            for (const item of itemsData.items || []) {
                const snippet = item.snippet;
                const videoId = snippet?.resourceId?.videoId;

                // Ignore deleted, private, or otherwise unavailable videos.
                if (
                    !videoId ||
                    snippet.title === "Deleted video" ||
                    snippet.title === "Private video"
                ) {
                    continue;
                }

                const thumbnails = snippet.thumbnails || {};

                importedItems.push({
                    videoId,
                    title: snippet.title,
                    thumbnail:
                        thumbnails.medium?.url ||
                        thumbnails.default?.url ||
                        ""
                });
            }

            nextPageToken = itemsData.nextPageToken || "";
        } while (nextPageToken);

        res.json({
            title: playlistTitle,
            items: importedItems,
            sourceTrackCount: importedItems.length
        });
    } catch (error) {
        console.error("Playlist import error:", error);

        res.status(error.statusCode || 500).json({
            error: error.message || "The server failed to import the playlist."
        });
    }
});

// Import a Spotify playlist through its public embed page. This intentionally
// does not use the Spotify Web API, so no Spotify client ID or user login is
// required. The embed page exposes public playlist metadata in __NEXT_DATA__.
async function importSpotifyPlaylist(playlistId) {
    const embedUrl =
        `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`;

    const response = await fetch(embedUrl, {
        headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36"
        }
    });

    const html = await response.text();

    if (!response.ok) {
        const error = new Error(
            response.status === 404
                ? "Spotify playlist not found. Make sure the playlist is public."
                : "Spotify could not load that playlist."
        );

        error.statusCode = response.status === 404 ? 404 : 502;
        throw error;
    }

    const playlist = parseSpotifyEmbedPage(html);

    if (!playlist.tracks.length) {
        const error = new Error(
            "No public tracks were found. Make sure the Spotify playlist is public."
        );
        error.statusCode = 404;
        throw error;
    }

    const importedItems = [];
    const matchResults = [];

    // Keep the requests sequential so a large playlist does not immediately
    // exhaust the YouTube Data API quota.
    for (const track of playlist.tracks) {
        const video = await findYouTubeTrack({
            title: track.title,
            artist: track.artist,
            thumbnail: track.thumbnail,
            durationSeconds: track.durationSeconds
        });

        matchResults.push({
            source: {
                title: track.title,
                artist: track.artist,
                thumbnail: track.thumbnail,
                durationSeconds: track.durationSeconds
            },
            matched: video
        });

        if (video) {
            importedItems.push(video);
        }
    }

    return {
        title: playlist.title,
        items: importedItems,
        sourceTrackCount: playlist.tracks.length,
        matchResults
    };
}

function parseSpotifyEmbedPage(html) {
    const jsonDocuments = extractJsonDocuments(html);
    const tracks = [];
    const seenTracks = new Set();
    let playlistTitle = "Imported Spotify Playlist";

    for (const document of jsonDocuments) {
        if (playlistTitle === "Imported Spotify Playlist") {
            playlistTitle = findSpotifyPlaylistTitle(document) || playlistTitle;
        }

        walkJson(document, (value) => {
            const track = normalizeSpotifyTrack(value);

            if (!track) {
                return;
            }

            const key = track.uri || `${track.artist}\u0000${track.title}`;

            if (seenTracks.has(key)) {
                return;
            }

            seenTracks.add(key);
            tracks.push(track);
        });
    }

    if (playlistTitle === "Imported Spotify Playlist") {
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

        if (titleMatch) {
            playlistTitle = decodeHtmlEntities(titleMatch[1])
                .replace(/\s*[·|-]\s*Spotify\s*$/i, "")
                .trim() || playlistTitle;
        }
    }

    return {
        title: playlistTitle,
        tracks
    };
}

function extractJsonDocuments(html) {
    const documents = [];
    const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match;

    while ((match = scriptPattern.exec(html)) !== null) {
        const attributes = match[1] || "";
        const isJsonScript =
            /application\/json/i.test(attributes) ||
            /__NEXT_DATA__/i.test(attributes);

        if (!isJsonScript) {
            continue;
        }

        const scriptText = match[2]
            .replace(/^<!--/, "")
            .replace(/-->$/, "")
            .trim();

        if (!scriptText) {
            continue;
        }

        try {
            documents.push(JSON.parse(scriptText));
        } catch {
            // Spotify may include a non-JSON script with a JSON-like type.
            // Other script blocks are still valid candidates for parsing.
        }
    }

    return documents;
}

function walkJson(value, visitor) {
    if (!value || typeof value !== "object") {
        return;
    }

    visitor(value);

    if (Array.isArray(value)) {
        for (const item of value) {
            walkJson(item, visitor);
        }

        return;
    }

    for (const child of Object.values(value)) {
        walkJson(child, visitor);
    }
}

function normalizeSpotifyTrack(value) {
    if (!value || typeof value !== "object") {
        return null;
    }

    const name = typeof value.name === "string"
        ? decodeHtmlEntities(value.name).trim()
        : typeof value.title === "string"
            ? decodeHtmlEntities(value.title).trim()
            : "";

    const uri = typeof value.uri === "string"
        ? value.uri
        : "";

    const externalUrl = value.external_urls?.spotify || "";
    const isTrack =
        value.type === "track" ||
        value.entityType === "track" ||
        /^spotify:track:/i.test(uri) ||
        /\/track\//i.test(externalUrl);

    if (!name || !isTrack || value.is_local) {
        return null;
    }

    const artists = Array.isArray(value.artists)
        ? value.artists
        : Array.isArray(value.artists?.items)
            ? value.artists.items
            : [];

    const artist = artists
        .map((item) => item?.name)
        .filter((item) => typeof item === "string" && item.trim())
        .map((item) => decodeHtmlEntities(item.trim()))
        .join(", ") || (
            typeof value.subtitle === "string"
                ? decodeHtmlEntities(value.subtitle).trim()
                : ""
        );

    if (!artist) {
        return null;
    }

    const imageCollections = [
        value.album?.images,
        value.images,
        value.coverArt?.sources
    ];
    const thumbnail = imageCollections
        .filter(Array.isArray)
        .flat()
        .map((image) => image?.url || image?.uri || image?.src || "")
        .map(normalizeSpotifyImageUrl)
        .find(Boolean) || "";

    return {
        title: name,
        artist,
        thumbnail,
        durationSeconds: parseSpotifyDurationSeconds(value),
        uri: uri || value.id || `${artist}\u0000${name}`
    };
}

function normalizeSpotifyImageUrl(value) {
    if (typeof value !== "string") {
        return "";
    }

    const imageValue = value.trim();

    if (/^spotify:image:/i.test(imageValue)) {
        return `https://i.scdn.co/image/${imageValue.replace(/^spotify:image:/i, "")}`;
    }

    if (/^image:\/\//i.test(imageValue)) {
        return `https://i.scdn.co/image/${imageValue.replace(/^image:\/\//i, "")}`;
    }

    return imageValue;
}

function parseSpotifyDurationSeconds(value) {
    const duration = value?.duration;

    if (typeof duration === "number" && Number.isFinite(duration)) {
        return duration > 10000
            ? Math.round(duration / 1000)
            : Math.round(duration);
    }

    if (typeof duration === "string") {
        const clockMatch = duration.trim().match(/^(\d+):([0-5]\d)$/);

        if (clockMatch) {
            return Number(clockMatch[1]) * 60 + Number(clockMatch[2]);
        }

        if (Number.isFinite(Number(duration))) {
            const numericDuration = Number(duration);
            return numericDuration > 10000
                ? Math.round(numericDuration / 1000)
                : Math.round(numericDuration);
        }
    }

    const milliseconds = [
        value?.duration_ms,
        value?.durationMs,
        duration?.totalMilliseconds,
        duration?.milliseconds,
        duration?.ms
    ].find((candidate) =>
        candidate !== null &&
        candidate !== undefined &&
        Number.isFinite(Number(candidate))
    );

    if (milliseconds !== undefined) {
        return Math.round(Number(milliseconds) / 1000);
    }

    const seconds = [
        value?.durationSeconds,
        duration?.totalSeconds,
        duration?.seconds
    ].find((candidate) =>
        candidate !== null &&
        candidate !== undefined &&
        Number.isFinite(Number(candidate))
    );

    if (seconds !== undefined) {
        return Math.round(Number(seconds));
    }

    let discoveredDuration = null;

    walkJson(value, (node) => {
        for (const [key, candidate] of Object.entries(node)) {
            if (!/duration/i.test(key) || candidate === null || candidate === undefined) {
                continue;
            }

            if (typeof candidate === "number" && Number.isFinite(candidate)) {
                discoveredDuration = /second/i.test(key) || candidate <= 10000
                    ? Math.round(candidate)
                    : Math.round(candidate / 1000);
                return;
            }

            if (typeof candidate === "string") {
                const clockMatch = candidate.trim().match(/^(\d+):([0-5]\d)$/);

                if (clockMatch) {
                    discoveredDuration =
                        Number(clockMatch[1]) * 60 + Number(clockMatch[2]);
                    return;
                }
            }
        }
    });

    return discoveredDuration;
}

function findSpotifyPlaylistTitle(document) {
    const entity = document?.props?.pageProps?.state?.data?.entity;
    const title = entity?.name || entity?.title;

    return typeof title === "string"
        ? decodeHtmlEntities(title).trim()
        : "";
}

function decodeHtmlEntities(value) {
    return value
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">");
}

function isSpotifyPlaylistUrl(value) {
    return typeof value === "string" && (
        /^spotify:playlist:/i.test(value.trim()) ||
        /(?:^|\.)spotify\.com$/i.test(getHostname(value)) ||
        /(?:^|\.)spotify\.link$/i.test(getHostname(value))
    );
}

function getHostname(value) {
    try {
        return new URL(value.trim()).hostname;
    } catch {
        return "";
    }
}

async function resolveSpotifyPlaylistId(value) {
    const directId = extractSpotifyPlaylistId(value);

    if (directId) {
        return directId;
    }

    try {
        const url = new URL(value.trim());

        if (url.hostname.replace(/^www\./, "") !== "spotify.link") {
            return null;
        }

        const response = await fetch(url, {
            redirect: "follow",
            headers: {
                Accept: "text/html,application/xhtml+xml",
                "User-Agent": "Mozilla/5.0"
            }
        });

        return extractSpotifyPlaylistId(response.url);
    } catch {
        return null;
    }
}

function extractSpotifyPlaylistId(value) {
    if (!value || typeof value !== "string") {
        return null;
    }

    const trimmedValue = value.trim();
    const uriMatch = trimmedValue.match(
        /^spotify:playlist:([a-zA-Z0-9]{10,64})$/i
    );

    if (uriMatch) {
        return uriMatch[1];
    }

    if (/^[a-zA-Z0-9]{10,64}$/.test(trimmedValue)) {
        return trimmedValue;
    }

    try {
        const url = new URL(trimmedValue);
        const hostname = url.hostname.replace(/^www\./, "").toLowerCase();

        if (hostname !== "open.spotify.com" && hostname !== "spotify.com") {
            return null;
        }

        const parts = url.pathname.split("/").filter(Boolean);
        const playlistIndex = parts.findIndex(
            (part) => part.toLowerCase() === "playlist"
        );
        const possibleId = playlistIndex >= 0
            ? parts[playlistIndex + 1]
            : null;

        return possibleId && /^[a-zA-Z0-9]{10,64}$/.test(possibleId)
            ? possibleId
            : null;
    } catch {
        return null;
    }
}

async function findYouTubeTrack(track) {
    const query = [track.title, track.artist]
        .filter((part) => typeof part === "string" && part.trim())
        .join(" - ");

    if (!query) {
        return null;
    }

    const cacheKey = createTrackCacheKey(track);
    const cached = getCachedTrack(cacheKey);

    if (cached.hit) {
        if (cached.value) {
            console.log(
                `[Track search cached match] ${query} -> ${cached.value.title} (${cached.value.videoId})`
            );
        } else {
            console.log(`[Track search cached no match] ${query}`);
        }
        return cached.value;
    }

    if (!API_KEY) {
        throw new Error("YOUTUBE_API_KEY is not configured on the server.");
    }

    const searchUrl =
        "https://www.googleapis.com/youtube/v3/search" +
        `?part=snippet&type=video&maxResults=3&q=${encodeURIComponent(query)}` +
        `&key=${API_KEY}`;

    console.log(`[Track search] ${query}`);

    const response = await fetch(searchUrl);
    const data = await response.json();

    if (!response.ok || data.error) {
        const error = new Error(
            data.error?.message ||
            `YouTube search failed with status ${response.status}.`
        );
        error.statusCode = response.status || 502;
        throw error;
    }

    const searchItems = (data.items || []).filter((item) => item.id?.videoId);

    if (!searchItems.length) {
        console.log("[Track search results] []");
        console.log("[Track search match] No YouTube results");
        saveTrackCache(cacheKey, null);
        return null;
    }

    // Search results do not include duration. Fetch the durations for all three
    // candidates in one request, then keep the first duration match within the
    // configured tolerance.
    const videoIds = searchItems.map((item) => item.id.videoId).join(",");
    const detailsUrl =
        "https://www.googleapis.com/youtube/v3/videos" +
        `?part=contentDetails&id=${encodeURIComponent(videoIds)}` +
        `&key=${API_KEY}`;
    const detailsResponse = await fetch(detailsUrl);
    const detailsData = await detailsResponse.json();

    if (!detailsResponse.ok || detailsData.error) {
        const error = new Error(
            detailsData.error?.message ||
            `YouTube duration lookup failed with status ${detailsResponse.status}.`
        );
        error.statusCode = detailsResponse.status || 502;
        throw error;
    }

    const durations = new Map(
        (detailsData.items || []).map((item) => [
            item.id,
            parseYouTubeDuration(item.contentDetails?.duration)
        ])
    );

    console.log(
        "[Track search results]",
        searchItems.map((item, index) => ({
            rank: index + 1,
            videoId: item.id.videoId,
            title: item.snippet?.title || "",
            durationSeconds: durations.get(item.id.videoId) ?? null,
            targetDurationSeconds: track.durationSeconds
        }))
    );

    const result = searchItems.find((item) => {
        const videoDuration = durations.get(item.id.videoId);
        return track.durationSeconds !== null &&
            videoDuration !== null &&
            Math.abs(videoDuration - track.durationSeconds) <=
                DURATION_TOLERANCE_SECONDS;
    });

    console.log(
        `[Track search match] ${result ? result.snippet?.title || result.id.videoId : "No duration match"}`
    );

    if (!result) {
        saveTrackCache(cacheKey, null);
        return null;
    }

    const videoId = result.id.videoId;

    if (!videoId) {
        return null;
    }

    const matchedVideo = {
        videoId,
        title: result.snippet?.title || query,
        thumbnail:
            result.snippet?.thumbnails?.medium?.url ||
            result.snippet?.thumbnails?.default?.url ||
            track.thumbnail ||
            ""
    };

    saveTrackCache(cacheKey, matchedVideo);
    return matchedVideo;
}

function loadTrackCache() {
    try {
        if (!fs.existsSync(TRACK_CACHE_FILE)) {
            return {};
        }

        const parsed = JSON.parse(fs.readFileSync(TRACK_CACHE_FILE, "utf8"));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
        console.warn("Could not load the YouTube track cache:", error.message);
        return {};
    }
}

function createTrackCacheKey(track) {
    const normalize = (value) => String(value || "")
        .normalize("NFKC")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");

    return [
        "duration-v2",
        normalize(track.artist),
        normalize(track.title),
        track.durationSeconds !== null &&
            track.durationSeconds !== undefined &&
            Number.isFinite(Number(track.durationSeconds))
            ? Math.round(Number(track.durationSeconds))
            : "unknown"
    ].join("|");
}

function getCachedTrack(cacheKey) {
    const entry = trackCache[cacheKey];

    if (!entry || !Number.isFinite(entry.savedAt)) {
        return { hit: false, value: null };
    }

    const ttl = entry.value ? MATCH_CACHE_TTL_MS : FAILED_MATCH_CACHE_TTL_MS;

    if (Date.now() - entry.savedAt > ttl) {
        delete trackCache[cacheKey];
        persistTrackCache();
        return { hit: false, value: null };
    }

    return { hit: true, value: entry.value || null };
}

function saveTrackCache(cacheKey, value) {
    trackCache[cacheKey] = {
        savedAt: Date.now(),
        value
    };
    persistTrackCache();
}

function persistTrackCache() {
    try {
        fs.writeFileSync(
            TRACK_CACHE_FILE,
            JSON.stringify(trackCache, null, 2),
            "utf8"
        );
    } catch (error) {
        console.warn("Could not save the YouTube track cache:", error.message);
    }
}

function parseYouTubeDuration(duration) {
    if (typeof duration !== "string") {
        return null;
    }

    const match = duration.match(
        /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i
    );

    if (!match) {
        return null;
    }

    return (Number(match[1] || 0) * 3600) +
        (Number(match[2] || 0) * 60) +
        Number(match[3] || 0);
}

function extractPlaylistId(value) {
    if (!value || typeof value !== "string") {
        return null;
    }

    try {
        const url = new URL(value.trim());
        const hostname = url.hostname.replace(/^www\./, "");

        if (
            hostname !== "youtube.com" &&
            hostname !== "m.youtube.com" &&
            hostname !== "music.youtube.com" &&
            hostname !== "youtu.be"
        ) {
            return null;
        }

        return url.searchParams.get("list");
    } catch {
        // Also permit the user to enter a playlist ID directly.
        const possibleId = value.trim();

        return /^[a-zA-Z0-9_-]+$/.test(possibleId)
            ? possibleId
            : null;
    }
}



const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
