# DracJ

DracJ is a browser-based music playlist manager and player built for listeners who want more control over their music libraries. It lets users search YouTube, build playlists, import existing public playlists, and export their playlists without creating an account.

## Features

- Search YouTube's catalog for songs, artists, albums, and videos.
- Create, rename, select, and delete playlists.
- Add songs to playlists and remove songs when needed.
- Play songs through the embedded YouTube player.
- Use autoplay, shuffle, repeat-song, and repeat-playlist playback modes.
- Import public playlists from YouTube or Spotify.
- Review imported tracks when an automatic YouTube match needs confirmation.
- Export playlists as a JSON backup file.
- Move the exported playlist file to another DracJ instance.
- Use DracJ without an account; playlist data is saved locally in the browser.
- Customize playback, appearance, search results, duplicate handling, and playlist display settings.
- Use dark, light, or system themes with selectable accent colors.

## Tech Stack

- **Frontend:** HTML, CSS, and vanilla JavaScript
- **Backend:** Node.js with Express
- **External service:** YouTube Data API and YouTube embedded player
- **Storage:** Browser `localStorage` for playlists and settings; JSON/CSV files for optional server analytics

## Requirements

- Node.js 18 or newer
- npm
- A YouTube Data API key with access to the YouTube Data API v3

## Getting Started

1. Open a terminal in the `DracJ` directory.

2. Install the dependencies:

   ```bash
   npm install
   ```

3. Create a `.env` file in the `DracJ` directory:

   ```env
   YOUTUBE_API_KEY=your_youtube_api_key_here
   ```

4. Start the server:

   ```bash
   npm start
   ```

5. Open [http://localhost:3000](http://localhost:3000) in your browser. Set the `PORT` environment variable if you want to use a different port.

## Using DracJ

### Search and playback

Enter a search term to query YouTube. Select a result to load it in the player, then add it to the currently selected playlist.

### Creating playlists

Use the playlist controls to create a playlist, select it, rename it, or delete it. Playlist changes are saved locally in the browser.

### Importing playlists

1. Open **Import**.
2. Paste a public YouTube or Spotify playlist URL.
3. Select **Import Playlist**.
4. Review any tracks that need a different YouTube match.
5. Accept or remove unmatched tracks before finishing the import.

Spotify imports do not require a Spotify client ID or user sign-in. Imported playlist matching uses YouTube search results and may require manual review when titles are ambiguous.

### Exporting playlists

Open **Settings**, choose **Export playlists**, and save the generated `dracj-playlists-backup.json` file. The file can be shared or imported into another DracJ instance.

### Settings

DracJ includes settings for:

- Autoplay and repeat behavior
- Default volume
- Video quality
- Theme and accent color
- Compact playlist view
- Thumbnail visibility
- Number of search results
- Duplicate handling
- Optional display name

## API Routes

The Express server provides the following application routes:

- `GET /api/search?q=<query>&maxResults=<10|25|50>` — searches YouTube videos.
- `GET /api/import-playlist?url=<playlist-url>` — imports a public YouTube or Spotify playlist.
- `POST /api/import-match` — saves a user-confirmed import match.
- `GET /api/analytics` — returns aggregate usage statistics.
- `POST /api/analytics/event` — records session, playlist-created, and song-listened events.

## Privacy and Data Notes

- DracJ does not require users to create an account.
- Playlists and preferences are stored in the browser's local storage.
- The server uses the YouTube API key for API requests; keep the key in `.env` and do not commit it.
- The optional analytics feature stores generated user identifiers and basic usage events on the server.
- Imported playlists must be public and accessible through their source URL.

## Project Structure

```text
DracJ/
├── public/
│   ├── index.html    # User interface and styling
│   └── app.js        # Playlist, search, playback, import, and settings logic
├── server.js         # Express server and API routes
├── package.json      # Project scripts and dependencies
├── package-lock.json # Locked dependency versions
└── youtube-track-cache.json # Cached track matches
```

## Project Status

DracJ is a CS4800 software engineering course project and is intended as a working prototype for cross-device playlist management and flexible music playback.
