let player;
let playlists = {};
let currentPlaylist = "My Playlist";
let shuffleMode = false;
let playAllIndex = -1;
let shuffleOrder = [];
let pendingVolumeRestore = null;
let pendingMuteRestore = false;
let importReviewState = null;
let playbackSessionId = 0;
let countedPlaybackSessionId = 0;

const USER_ACTIVITY_KEY = "dracjUserActivity";
const USER_ID_KEY = "dracjUserId";
let userActivity = {
    userId: "",
    user: "",
    madePlaylist: false,
    songsListened: 0
};

function createUserId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
        return globalThis.crypto.randomUUID();
    }

    return `user-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function loadUserActivity() {
    let userId = localStorage.getItem(USER_ID_KEY);
    if (!userId) {
        userId = createUserId();
        localStorage.setItem(USER_ID_KEY, userId);
    }

    try {
        const saved = JSON.parse(localStorage.getItem(USER_ACTIVITY_KEY) || "{}");
        userActivity = {
            ...userActivity,
            ...saved,
            userId,
            madePlaylist: saved.madePlaylist === true,
            songsListened: Number.isFinite(Number(saved.songsListened))
                ? Math.max(0, Math.floor(Number(saved.songsListened)))
                : 0
        };
    } catch {
        // Keep the defaults if older or invalid local data is present.
    }
}

function saveUserActivity() {
    localStorage.setItem(USER_ACTIVITY_KEY, JSON.stringify(userActivity));
    window.dispatchEvent(new Event("dracj-user-activity-changed"));
}

async function sendAnalyticsEvent(event) {
    try {
        const response = await fetch("/api/analytics/event", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: userActivity.userId, event })
        });
        const data = await response.json();
        if (data.summary) {
            window.dispatchEvent(new CustomEvent("dracj-analytics-updated", {
                detail: data.summary
            }));
        }
    } catch {
        // Analytics must not interrupt playback or playlist actions.
    }
}

function recordPlaylistCreated() {
    userActivity.madePlaylist = true;
    saveUserActivity();
    sendAnalyticsEvent("playlist-created");
}

function recordSongListened() {
    if (countedPlaybackSessionId === playbackSessionId) {
        return;
    }

    countedPlaybackSessionId = playbackSessionId;
    userActivity.songsListened += 1;
    saveUserActivity();
    sendAnalyticsEvent("song-listened");
}

loadUserActivity();
sendAnalyticsEvent("session");


/* ============================================================
   PLAYBACK SETTINGS
============================================================ */

function getPlaybackSettings() {
    const settings = window.dracjSettings || {};

    return {
        autoplay: settings.autoplay !== false,

        repeatMode: ["off", "playlist", "song"].includes(
            settings.repeatMode
        )
            ? settings.repeatMode
            : "off",

        volume: Number.isFinite(Number(settings.volume))
            ? Math.min(
                100,
                Math.max(0, Number(settings.volume))
            )
            : 75,

        quality: [
            "auto",
            "small",
            "medium",
            "hd720"
        ].includes(settings.quality)
            ? settings.quality
            : "auto"
    };
}


function applyPlaybackSettings() {
    if (
        !player ||
        typeof player.setVolume !== "function"
    ) {
        return;
    }

    const settings = getPlaybackSettings();
    const volume = settings.volume;

    player.setVolume(volume);

    if (volume === 0) {
        player.mute();
    } else {
        player.unMute();
    }

    if (
        settings.quality !== "auto" &&
        typeof player.setPlaybackQuality === "function"
    ) {
        player.setPlaybackQuality(
            settings.quality
        );
    }
}

/*
  Loading another video can cause the YouTube player to reinitialize its
  playback state. Keep the user's current volume when that happens instead
  of applying the saved default volume again.
*/
function loadVideoPreservingVolume(videoId) {
    if (!player || typeof player.loadVideoById !== "function") {
        return;
    }

    pendingVolumeRestore = typeof player.getVolume === "function"
        ? player.getVolume()
        : null;
    pendingMuteRestore = typeof player.isMuted === "function"
        ? player.isMuted()
        : false;

    playbackSessionId += 1;

    player.loadVideoById(videoId);
}


function restorePendingVolume() {
    if (
        pendingVolumeRestore === null ||
        !player ||
        typeof player.setVolume !== "function"
    ) {
        return;
    }

    player.setVolume(pendingVolumeRestore);

    if (pendingMuteRestore) {
        player.mute();
    } else {
        player.unMute();
    }

    pendingVolumeRestore = null;
}

/* ============================================================
   YOUTUBE PLAYER
============================================================ */

window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player("player", {
        height: "100%",
        width: "100%",
        videoId: "",

        playerVars: {
            origin: window.location.origin,
            enablejsapi: 1
        },

        events: {
            onReady: function () {
            applyPlaybackSettings();

            /*
            Apply it again after the iframe has completely settled.
            */
            setTimeout(
                applyPlaybackSettings,
                500
            );
        },

            onStateChange: onPlayerStateChange
        }
    });
};


function onPlayerStateChange(event) {
    if (event.data === YT.PlayerState.PLAYING) {
        restorePendingVolume();
        recordSongListened();
    }

    if (event.data === YT.PlayerState.ENDED) {
        const settings = getPlaybackSettings();

        /*
          Repeat the currently playing song.
        */
        if (settings.repeatMode === "song") {
            player.seekTo(0, true);
            player.playVideo();
            return;
        }

        /*
          Continue to the next song when autoplay is enabled.

          Repeat playlist also continues playback even if autoplay
          has been turned off, because selecting repeat playlist
          indicates that the playlist should continue looping.
        */
        if (
            settings.autoplay ||
            settings.repeatMode === "playlist"
        ) {
            playNextInPlaylist(
                settings.repeatMode === "playlist"
            );
        }
    }
}


/*
  The settings script inside the HTML sends this event whenever
  the user changes one of the settings.
*/
window.addEventListener(
    "dracj-settings-changed",
    function (event) {
        if (
            !player ||
            typeof player.setVolume !== "function"
        ) {
            return;
        }

        const volume = Number(
            event.detail?.volume ??
            window.dracjSettings?.volume ??
            75
        );

        player.setVolume(volume);

        if (volume === 0) {
            player.mute();
        } else {
            player.unMute();
        }

        applyPlaybackSettings();
    }
);


/* ============================================================
   SEARCH
============================================================ */

document
    .getElementById("searchForm")
    .addEventListener("submit", handleSearch);


async function handleSearch(event) {
    event.preventDefault();

    const query = document
        .getElementById("searchInput")
        .value
        .trim();

    const resultsCard =
        document.getElementById("resultsCard");

    const resultsDiv =
        document.getElementById("results");

    if (!query) {
        resultsCard.style.display = "none";
        return;
    }

    try {
        const response = await fetch(
            `/api/search?q=${
                encodeURIComponent(query)
            }`
        );

        const data = await response.json();

        console.log("API response:", data);

        if (!response.ok || data.error) {
            resultsCard.style.display = "block";

            resultsDiv.innerHTML = `
                <p class="empty-state">
                    Search is unavailable right now. Make sure the DracJ server is running with <code>npm start</code>.
                </p>
            `;

            return;
        }

        resultsCard.style.display = "block";
        renderResults(data.items || []);
    } catch (error) {
        console.error("Search failed:", error);

        resultsCard.style.display = "block";

        resultsDiv.innerHTML = `
            <p class="empty-state">
                DracJ could not reach the search service. Start the app with <code>npm start</code> and try again.
            </p>
        `;
    }
}


function renderResults(items) {
    const resultsDiv =
        document.getElementById("results");

    resultsDiv.innerHTML = "";

    if (items.length === 0) {
        resultsDiv.innerHTML = `
            <p class="empty-state">
                No results found.
            </p>
        `;

        return;
    }

    items.forEach((item) => {
        const videoId = item.id.videoId;
        const title = item.snippet.title;

        const thumbnail =
            item.snippet.thumbnails.medium?.url ||
            item.snippet.thumbnails.default.url;

        const card = document.createElement("div");
        card.className = "result-card";

        const image = document.createElement("img");
        image.src = thumbnail;
        image.alt = title;

        const content = document.createElement("div");
        content.className = "result-content";

        const titleElement =
            document.createElement("p");

        titleElement.className = "result-title";
        titleElement.textContent = title;

        const buttonRow =
            document.createElement("div");

        buttonRow.className = "button-row";

        const playButton =
            document.createElement("button");

        playButton.textContent = "Play";

        /*
          A search result is not yet part of the active playlist,
          so no playlist index is provided.
        */
        playButton.addEventListener(
            "click",
            () => play(videoId)
        );

        const addButton =
            document.createElement("button");

        addButton.textContent = "Add";
        addButton.className = "secondary-btn";

        addButton.addEventListener(
            "click",
            () => addToPlaylist(
                videoId,
                title,
                thumbnail
            )
        );

        buttonRow.appendChild(playButton);
        buttonRow.appendChild(addButton);

        content.appendChild(titleElement);
        content.appendChild(buttonRow);

        card.appendChild(image);
        card.appendChild(content);

        resultsDiv.appendChild(card);
    });
}


/* ============================================================
   PLAYLIST CREATION AND SELECTION
============================================================ */

function createPlaylist(name) {
    const trimmedName = name.trim();

    if (!trimmedName) {
        return;
    }

    if (!playlists[trimmedName]) {
        playlists[trimmedName] = [];
        currentPlaylist = trimmedName;
        recordPlaylistCreated();

        savePlaylists();
        renderPlaylistSelector();
        renderPlaylist();
        updatePlaylistTitle();
    }
}


function handleCreatePlaylist() {
    const input =
        document.getElementById("newPlaylistName");

    createPlaylist(input.value);

    input.value = "";
}


function switchPlaylist(name) {
    if (!playlists[name]) {
        return;
    }

    currentPlaylist = name;

    /*
      Stop tracking the previous playlist's playback position.
    */
    playAllIndex = -1;
    shuffleMode = false;
    shuffleOrder = [];

    savePlaylists();
    renderPlaylistSelector();
    renderPlaylist();
    updatePlaylistTitle();
}


function deletePlaylist(name) {
    if (!playlists[name]) {
        return;
    }

    delete playlists[name];

    const names = Object.keys(playlists);

    if (names.length === 0) {
        playlists["My Playlist"] = [];
        currentPlaylist = "My Playlist";
    } else if (!playlists[currentPlaylist]) {
        currentPlaylist = names[0];
    }

    playAllIndex = -1;
    shuffleMode = false;
    shuffleOrder = [];

    savePlaylists();
    renderPlaylistSelector();
    renderPlaylist();
    updatePlaylistTitle();
}


function renamePlaylist(oldName, requestedName) {
    if (!playlists[oldName] || typeof requestedName !== "string") {
        return false;
    }

    const newName = requestedName.trim();

    if (!newName || newName === oldName) {
        return false;
    }

    if (playlists[newName]) {
        return false;
    }

    playlists[newName] = playlists[oldName];
    delete playlists[oldName];

    if (currentPlaylist === oldName) {
        currentPlaylist = newName;
    }

    savePlaylists();
    renderPlaylistSelector();
    renderPlaylist();
    updatePlaylistTitle();

    return true;
}


/* ============================================================
   ADDING AND REMOVING SONGS
============================================================ */

function addToPlaylist(
    videoId,
    title,
    thumbnail
) {
    if (!playlists[currentPlaylist]) {
        playlists[currentPlaylist] = [];
    }

    const settings = window.dracjSettings || {};

    /*
      Skip duplicate songs when that setting is selected.
    */
    if (settings.duplicateHandling !== "allow") {
        const duplicateExists =
            playlists[currentPlaylist].some(
                (song) => song.videoId === videoId
            );

        if (duplicateExists) {
            console.log(
                "This song is already in the playlist."
            );

            return;
        }
    }

    playlists[currentPlaylist].push({
        videoId,
        title,
        thumbnail
    });

    savePlaylists();
    renderPlaylist();
}


function removeFromPlaylist(index) {
    if (!playlists[currentPlaylist]) {
        return;
    }

    playlists[currentPlaylist].splice(index, 1);

    /*
      Reset playback tracking if removing a song could make the
      stored index point to the wrong item.
    */
    playAllIndex = -1;
    shuffleMode = false;
    shuffleOrder = [];

    savePlaylists();
    renderPlaylist();
}


/* ============================================================
   PLAYBACK CONTROLS
============================================================ */

function playAllFromPlaylist() {
    const list = playlists[currentPlaylist];

    if (
        !list ||
        list.length === 0 ||
        !player
    ) {
        return;
    }

    shuffleMode = false;
    shuffleOrder = [];
    playAllIndex = 0;

    loadVideoPreservingVolume(
        list[playAllIndex].videoId
    );
}


function playNextInPlaylist(
    repeatPlaylist = false
) {
    const list = playlists[currentPlaylist];

    if (
        !list ||
        list.length === 0 ||
        playAllIndex === -1 ||
        !player
    ) {
        return;
    }

    /*
      Normal playlist order.
    */
    if (!shuffleMode) {
        if (playAllIndex < list.length - 1) {
            playAllIndex++;

            loadVideoPreservingVolume(
                list[playAllIndex].videoId
            );
        } else if (repeatPlaylist) {
            playAllIndex = 0;

            loadVideoPreservingVolume(
                list[0].videoId
            );
        } else {
            playAllIndex = -1;

            console.log(
                "Playlist finished."
            );
        }

        return;
    }

    /*
      Shuffled playlist order.
    */
    playAllIndex++;

    if (playAllIndex < shuffleOrder.length) {
        const songIndex =
            shuffleOrder[playAllIndex];

        loadVideoPreservingVolume(
            list[songIndex].videoId
        );
    } else if (
        repeatPlaylist &&
        shuffleOrder.length > 0
    ) {
        playAllIndex = 0;

        const firstShuffledIndex =
            shuffleOrder[0];

        loadVideoPreservingVolume(
            list[firstShuffledIndex].videoId
        );
    } else {
        playAllIndex = -1;
        shuffleMode = false;
        shuffleOrder = [];
    }
}


/*
  playlistIndex is provided when a song is played from the
  playlist. It remains -1 when playing a search result.
*/
function play(
    videoId,
    playlistIndex = -1
) {
    if (!player) {
        return;
    }

    shuffleMode = false;
    shuffleOrder = [];
    playAllIndex = playlistIndex;

    const song = playlists[currentPlaylist]?.[playlistIndex];
    const nowPlayingTitle = document.getElementById("nowPlayingTitle");
    const nowPlayingHint = document.getElementById("nowPlayingHint");

    if (nowPlayingTitle) {
        nowPlayingTitle.textContent = song?.title || "Playing from search";
    }

    if (nowPlayingHint) {
        nowPlayingHint.textContent = song
            ? `${currentPlaylist} · YouTube`
            : "Search result · YouTube";
    }

    loadVideoPreservingVolume(videoId);
}


function shufflePlaylist() {
    const list = playlists[currentPlaylist];

    if (
        !list ||
        list.length === 0 ||
        !player
    ) {
        return;
    }

    shuffleMode = true;
    playAllIndex = 0;

    shuffleOrder = [
        ...Array(list.length).keys()
    ];

    /*
      Fisher-Yates shuffle.
    */
    for (
        let index = shuffleOrder.length - 1;
        index > 0;
        index--
    ) {
        const randomIndex = Math.floor(
            Math.random() * (index + 1)
        );

        [
            shuffleOrder[index],
            shuffleOrder[randomIndex]
        ] = [
            shuffleOrder[randomIndex],
            shuffleOrder[index]
        ];
    }

    const firstSongIndex =
        shuffleOrder[0];

    loadVideoPreservingVolume(
        list[firstSongIndex].videoId
    );
}


/* ============================================================
   RENDER CURRENT PLAYLIST
============================================================ */

function renderPlaylist() {
    const playlistElement =
        document.getElementById("playlist");

    const playlistActions =
        document.getElementById("playlistActions");

    playlistElement.innerHTML = "";

    playlistActions.innerHTML = "";

    const activePlaylist =
        playlists[currentPlaylist] || [];

    updateDashboard();

    if (activePlaylist.length === 0) {
        playlistElement.innerHTML = `
            <li class="empty-state">
                This playlist is empty.
            </li>
        `;

        return;
    }

    const playlistButtonsContainer =
        document.createElement("div");

    playlistButtonsContainer.className =
        "playlist-buttons";

    playlistButtonsContainer.style.marginBottom =
        "10px";

    const playAllButton =
        document.createElement("button");

    playAllButton.className =
        "play-all-button";

    playAllButton.textContent =
        "Play All";

    playAllButton.addEventListener(
        "click",
        playAllFromPlaylist
    );

    const shuffleButton =
        document.createElement("button");

    shuffleButton.className =
        "shuffle-button";

    shuffleButton.textContent =
        "Shuffle";

    shuffleButton.addEventListener(
        "click",
        shufflePlaylist
    );

    playlistButtonsContainer.appendChild(
        playAllButton
    );

    playlistButtonsContainer.appendChild(
        shuffleButton
    );

    playlistActions.appendChild(
        playlistButtonsContainer
    );

    activePlaylist.forEach(
        (item, index) => {
            const listItem =
                document.createElement("li");

            listItem.className =
                "playlist-item";

            if (item.thumbnail) {
                const image =
                    document.createElement("img");

                image.src = item.thumbnail;
                image.alt = item.title;

                listItem.appendChild(image);
            }

            const textContainer =
                document.createElement("div");

            textContainer.className =
                "playlist-item-text";

            const title =
                document.createElement("span");

            title.className =
                "playlist-item-title";

            title.title = item.title;

            const maxCharacters = 25;

            title.textContent =
                item.title.length > maxCharacters
                    ? item.title.substring(
                        0,
                        maxCharacters - 3
                    ) + "..."
                    : item.title;

            const buttonRow =
                document.createElement("div");

            buttonRow.className =
                "button-row";

            const playButton =
                document.createElement("button");

            playButton.className = "icon-button play-track-button";
            playButton.textContent = "▶";
            playButton.title = "Play song";
            playButton.setAttribute("aria-label", `Play ${item.title}`);

            /*
              Pass the playlist index so autoplay knows which
              song should play next.
            */
            playButton.addEventListener(
                "click",
                () => play(
                    item.videoId,
                    index
                )
            );

            const removeButton =
                document.createElement("button");

            removeButton.textContent = "🗑";
            removeButton.className = "icon-button remove-track-button";
            removeButton.title = "Remove song";
            removeButton.setAttribute("aria-label", `Remove ${item.title}`);

            removeButton.addEventListener(
                "click",
                () => removeFromPlaylist(index)
            );

            buttonRow.appendChild(playButton);
            buttonRow.appendChild(removeButton);

            textContainer.appendChild(title);
            textContainer.appendChild(buttonRow);

            listItem.appendChild(
                textContainer
            );

            playlistElement.appendChild(
                listItem
            );
        }
    );
}


/* ============================================================
   RENDER PLAYLIST SELECTOR
============================================================ */

function renderPlaylistSelector() {
    const container =
        document.getElementById("playlistList");

    updateDashboard();

    container.innerHTML = "";

    Object.keys(playlists).forEach(
        (name) => {
            const item =
                document.createElement("div");

            item.style.display = "flex";
            item.style.justifyContent =
                "space-between";

            item.style.alignItems =
                "center";

            item.style.padding = "8px";

            item.style.border =
                "1px solid #ccc";

            item.style.marginBottom =
                "5px";

            item.style.cursor =
                "pointer";

            const title =
                document.createElement("span");

            title.textContent = name;

            const deleteButton =
                document.createElement("button");

            deleteButton.textContent = "🗑️";

            deleteButton.className =
                "secondary-btn";

            deleteButton.onclick = (
                event
            ) => {
                event.stopPropagation();
                deletePlaylist(name);
            };

            const renameButton =
                document.createElement("button");

            renameButton.textContent = "✎";
            renameButton.className = "secondary-btn";
            renameButton.type = "button";
            renameButton.title = "Rename playlist";
            renameButton.setAttribute("aria-label", `Rename ${name}`);
            renameButton.onclick = (
                event
            ) => {
                event.stopPropagation();

                const input =
                    document.createElement("input");

                input.type = "text";
                input.value = name;
                input.setAttribute("aria-label", "Playlist name");

                let finished = false;

                const finishRename = (save) => {
                    if (finished) {
                        return;
                    }

                    finished = true;

                    if (save) {
                        const renamed = renamePlaylist(
                            name,
                            input.value
                        );

                        if (renamed) {
                            return;
                        }
                    }

                    renderPlaylistSelector();
                };

                input.addEventListener(
                    "keydown",
                    (keyboardEvent) => {
                        if (keyboardEvent.key === "Enter") {
                            keyboardEvent.preventDefault();
                            finishRename(true);
                        }

                        if (keyboardEvent.key === "Escape") {
                            keyboardEvent.preventDefault();
                            finishRename(false);
                        }
                    }
                );

                input.addEventListener(
                    "blur",
                    () => finishRename(true)
                );

                item.replaceChild(input, title);
                input.focus();
                input.select();
            };

            if (name === currentPlaylist) {
                item.style.backgroundColor =
                    "#aaf";
            }

            item.onclick = () => {
                switchPlaylist(name);
            };

            const actionContainer =
                document.createElement("div");

            actionContainer.style.display = "flex";
            actionContainer.style.gap = "6px";

            actionContainer.appendChild(renameButton);
            actionContainer.appendChild(deleteButton);

            item.appendChild(title);
            item.appendChild(actionContainer);

            container.appendChild(item);
        }
    );
}


/* ============================================================
   LOCAL STORAGE
============================================================ */

function savePlaylists() {
    localStorage.setItem(
        "playlists",
        JSON.stringify(playlists)
    );

    localStorage.setItem(
        "currentPlaylist",
        currentPlaylist
    );
}


function loadPlaylists() {
    const savedPlaylists =
        localStorage.getItem("playlists");

    const savedCurrentPlaylist =
        localStorage.getItem(
            "currentPlaylist"
        );

    if (savedPlaylists) {
        try {
            playlists =
                JSON.parse(savedPlaylists);
        } catch (error) {
            console.error(
                "Could not load saved playlists:",
                error
            );

            playlists = {};
        }
    }

    if (
        !playlists ||
        Object.keys(playlists).length === 0
    ) {
        playlists = {
            "My Playlist": []
        };
    }

    if (
        savedCurrentPlaylist &&
        playlists[savedCurrentPlaylist]
    ) {
        currentPlaylist =
            savedCurrentPlaylist;
    } else {
        currentPlaylist =
            Object.keys(playlists)[0];
    }

    renderPlaylistSelector();
    renderPlaylist();
    updatePlaylistTitle();
}


function updatePlaylistTitle() {
    const titleElement =
        document.getElementById(
            "playlistTitle"
        );

    if (titleElement) {
        titleElement.textContent =
            currentPlaylist;
    }
}

function updateDashboard() {
    const playlistNames = Object.keys(playlists || {});
    const songCount = playlistNames.reduce(
        (total, name) => total + (playlists[name]?.length || 0),
        0
    );
    const currentCount = playlists[currentPlaylist]?.length || 0;

    const playlistStat = document.getElementById("playlistStat");
    const songStat = document.getElementById("songStat");
    const playlistCountLabel = document.getElementById("playlistCountLabel");
    const songCountLabel = document.getElementById("songCountLabel");

    if (playlistStat) playlistStat.textContent = playlistNames.length;
    if (songStat) songStat.textContent = songCount;
    if (playlistCountLabel) {
        playlistCountLabel.textContent = `${playlistNames.length} collection${playlistNames.length === 1 ? "" : "s"}`;
    }
    if (songCountLabel) {
        songCountLabel.textContent = `${currentCount} song${currentCount === 1 ? "" : "s"}`;
    }
}


/* ============================================================
   YOUTUBE AND SPOTIFY PLAYLIST IMPORTING
============================================================ */

const importButton =
    document.getElementById("importButton");

const importDropdown =
    document.getElementById(
        "importDropdown"
    );

const importPlaylistForm =
    document.getElementById(
        "importPlaylistForm"
    );

const playlistUrlInput =
    document.getElementById(
        "playlistUrlInput"
    );

const cancelImportButton =
    document.getElementById(
        "cancelImportButton"
    );

const confirmImportButton =
    document.getElementById(
        "confirmImportButton"
    );

const importMessage =
    document.getElementById(
        "importMessage"
    );

const importResultsOverlay =
    document.getElementById("importResultsOverlay");

const closeImportResultsButton =
    document.getElementById("closeImportResultsButton");

const importResultsTitle =
    document.getElementById("importResultsTitle");

const importResultsSummary =
    document.getElementById("importResultsSummary");

const importResultsList =
    document.getElementById("importResultsList");

const saveImportResultsButton =
    document.getElementById("saveImportResultsButton");

const acceptAllMatchesButton =
    document.getElementById("acceptAllMatchesButton");

const reviewUnmatchedButton =
    document.getElementById("reviewUnmatchedButton");


importButton.addEventListener(
    "click",
    (event) => {
        event.stopPropagation();

        if (importDropdown.hidden) {
            openImportDropdown();
        } else {
            closeImportDropdown();
        }
    }
);


cancelImportButton.addEventListener(
    "click",
    closeImportDropdown
);


closeImportResultsButton.addEventListener(
    "click",
    saveImportReview
);


saveImportResultsButton.addEventListener(
    "click",
    saveImportReview
);


acceptAllMatchesButton.addEventListener(
    "click",
    acceptAllImportMatches
);


reviewUnmatchedButton.addEventListener(
    "click",
    openSavedUnmatched
);


importResultsOverlay.addEventListener(
    "click",
    (event) => {
        if (event.target === importResultsOverlay) {
            saveImportReview();
        }
    }
);


importPlaylistForm.addEventListener(
    "submit",
    async (event) => {
        event.preventDefault();

        const playlistUrl = playlistUrlInput.value.trim();

        if (!playlistUrl) {
            showImportMessage(
                "Enter a YouTube or public Spotify playlist link."
            );

            return;
        }

        await importPlaylist(playlistUrl);
    }
);


importDropdown.addEventListener(
    "click",
    (event) => {
        event.stopPropagation();
    }
);


document.addEventListener(
    "click",
    () => {
        if (!importDropdown.hidden) {
            closeImportDropdown();
        }
    }
);


document.addEventListener(
    "keydown",
    (event) => {
        if (
            event.key === "Escape" &&
            !importDropdown.hidden
        ) {
            closeImportDropdown();
        }
    }
);


function openImportDropdown() {
    importDropdown.hidden = false;

    importButton.setAttribute(
        "aria-expanded",
        "true"
    );

    clearImportMessage();

    setTimeout(() => {
        playlistUrlInput.focus();
    }, 0);
}


function closeImportDropdown() {
    importDropdown.hidden = true;

    importButton.setAttribute(
        "aria-expanded",
        "false"
    );

    playlistUrlInput.value = "";
    clearImportMessage();
}

async function importPlaylist(
    playlistUrl
) {
    setImportLoading(true);
    clearImportMessage();

    try {
        const response = await fetch(
            `/api/import-playlist?url=${
                encodeURIComponent(playlistUrl)
            }`
        );

        const data = await response.json();

        if (!response.ok || data.error) {
            throw new Error(
                data.error ||
                "The playlist could not be imported."
            );
        }

        finishImportedPlaylist(data);
    } catch (error) {
        console.error(
            "Playlist import failed:",
            error
        );

        showImportMessage(
            error.message ||
            "The playlist could not be imported."
        );
    } finally {
        setImportLoading(false);
    }
}

function finishImportedPlaylist(data) {
    if (Array.isArray(data.matchResults)) {
        openImportReview(data);
        return;
    }

    if (!data.items?.length && !data.matchResults?.length) {
        throw new Error("This playlist does not contain any playable songs.");
    }

    if (data.items?.length) {
        const playlistName = createUniquePlaylistName(data.title || "Imported Playlist");
        playlists[playlistName] = data.items.map((item) => ({
            videoId: item.videoId,
            title: item.title,
            thumbnail: item.thumbnail
        }));
        currentPlaylist = playlistName;
        recordPlaylistCreated();

        savePlaylists();
        renderPlaylistSelector();
        renderPlaylist();
        updatePlaylistTitle();
    }

    const sourceTrackCount = Number(data.sourceTrackCount) || data.items.length;
    const skippedCount = Math.max(0, sourceTrackCount - data.items.length);
    showImportMessage(
        skippedCount
            ? `Imported ${data.items.length} of ${sourceTrackCount} songs. ${skippedCount} could not be matched.`
            : `Imported ${data.items.length} songs successfully.`,
        skippedCount === 0
    );

    setTimeout(closeImportDropdown, 1300);
}


function openImportReview(data) {
    const playlistName = createUniquePlaylistName(
        data.title || "Imported Playlist"
    );

    importReviewState = {
        title: data.title || "Imported Playlist",
        playlistName,
        results: data.matchResults.map((result) => ({
            source: result.source || {},
            matched: result.matched || null,
            decision: null,
            playlistName
        }))
    };

    renderImportResults();
    closeImportDropdown();
}


function acceptAllImportMatches() {
    if (!importReviewState) {
        return;
    }

    importReviewState.results.forEach((result) => {
        if (result.matched) {
            result.decision = "accepted";
        }
    });

    renderImportResults();
}


function renderImportResults() {
    const data = importReviewState;

    if (!data) {
        return;
    }

    const results = Array.isArray(data.matchResults)
        ? data.matchResults
        : data.results;

    const matchedCount = results.filter(
        (result) => result.decision === "accepted"
    ).length;
    const unresolvedCount = results.filter(
        (result) => result.decision !== "accepted"
    ).length;

    importResultsTitle.textContent = `${data.title} Review`;
    importResultsSummary.textContent =
        `${matchedCount} selected to add. ${unresolvedCount} still need a decision.`;

    importResultsList.replaceChildren();

    results.forEach((result, index) => {
        const source = result.source || {};
        const matched = result.matched;
        const row = document.createElement("div");
        row.className = "importResultRow";

        if (result.decision === "accepted") {
            row.classList.add("reviewAccepted");
        } else if (result.decision === "rejected") {
            row.classList.add("reviewRejected");
        }

        row.appendChild(createImportResultTrack(
            source.thumbnail,
            source.title || "Unknown Spotify track",
            source.artist || "Spotify",
            "Spotify"
        ));

        const arrow = document.createElement("div");
        arrow.className = "importResultArrow";
        arrow.textContent = "→";
        row.appendChild(arrow);

        if (matched) {
            row.appendChild(createImportResultTrack(
                matched.thumbnail,
                matched.title || "Matched YouTube video",
                "YouTube",
                "YouTube"
            ));
        } else {
            const failed = document.createElement("div");
            failed.className = "importResultStatus";
            failed.textContent = "Needs manual match";
            row.appendChild(failed);
        }

        const actions = document.createElement("div");
        actions.className = "importResultActions";

        if (matched && result.decision !== "accepted") {
            const acceptButton = document.createElement("button");
            acceptButton.className = "acceptMatchButton";
            acceptButton.textContent = "✓ Accept match";
            acceptButton.addEventListener("click", () => {
                result.decision = "accepted";
                renderImportResults();
            });
            actions.appendChild(acceptButton);
        }

        const removeButton = document.createElement("button");
        removeButton.className = "removeUnmatchedButton";
        removeButton.textContent = "Remove track";
        removeButton.addEventListener("click", () => {
            data.results.splice(index, 1);

            if (data.fromSavedUnmatched) {
                localStorage.setItem(
                    "dracj-unmatched-imports",
                    JSON.stringify(data.results.map((remaining) => ({
                        source: remaining.source,
                        matched: remaining.matched || null,
                        decision: remaining.decision || null,
                        playlistName: remaining.playlistName || data.playlistName || null
                    })))
                );
            }

            if (!data.results.length) {
                importResultsOverlay.hidden = true;
                importReviewState = null;
                updateUnmatchedButton();
                return;
            }

            renderImportResults();
            if (data.fromSavedUnmatched) {
                updateUnmatchedButton();
            }
        });
        actions.appendChild(removeButton);

        if (result.decision === "accepted") {
            const acceptedLabel = document.createElement("span");
            acceptedLabel.className = "importResultStatus matched";
            acceptedLabel.textContent = "Selected to add";
            actions.appendChild(acceptedLabel);
        }

        if (result.decision !== "accepted") {
            const manualInput = document.createElement("input");
            manualInput.className = "manualMatchInput";
            manualInput.placeholder = "Paste a YouTube link or video ID";
            manualInput.setAttribute("aria-label", `Manual match for ${source.title || "track"}`);

            const manualButton = document.createElement("button");
            manualButton.className = "secondary-btn";
            manualButton.textContent = "Add manually";
            manualButton.addEventListener("click", async () => {
                const videoId = extractYouTubeVideoId(manualInput.value);

                if (!videoId) {
                    manualInput.setCustomValidity("Enter a valid YouTube link or video ID.");
                    manualInput.reportValidity();
                    return;
                }

                const manualMatch = {
                    videoId,
                    title: source.title || "Imported track",
                    thumbnail: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
                };

                try {
                    const response = await fetch("/api/import-match", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({
                            source,
                            matched: manualMatch
                        })
                    });

                    if (!response.ok) {
                        throw new Error(`Cache update failed with status ${response.status}.`);
                    }
                } catch (error) {
                    console.error("Could not save manual import match:", error);
                }

                result.matched = manualMatch;
                result.decision = "accepted";
                renderImportResults();
            });
            actions.append(manualInput, manualButton);
        }

        row.appendChild(actions);
        importResultsList.appendChild(row);
    });

    saveImportResultsButton.textContent = `Save ${matchedCount} Selected Match${matchedCount === 1 ? "" : "es"}`;
    acceptAllMatchesButton.disabled = !results.some(
        (result) => result.matched && result.decision !== "accepted"
    );
    importResultsOverlay.hidden = false;
}


function extractYouTubeVideoId(value) {
    const input = String(value || "").trim();

    if (/^[a-zA-Z0-9_-]{11}$/.test(input)) {
        return input;
    }

    try {
        const url = new URL(input);
        if (url.hostname === "youtu.be") {
            return url.pathname.slice(1).match(/^[a-zA-Z0-9_-]{11}$/)?.[0] || null;
        }

        if (url.hostname.endsWith("youtube.com")) {
            return url.searchParams.get("v")?.match(/^[a-zA-Z0-9_-]{11}$/)?.[0] || null;
        }
    } catch {
        return null;
    }

    return null;
}


function saveImportReview() {
    if (!importReviewState) {
        return;
    }

    const accepted = importReviewState.results
        .filter((result) => result.decision === "accepted" && result.matched)
        .map((result) => result.matched);

    const fallbackPlaylistName = importReviewState.playlistName ||
        (importReviewState.fromSavedUnmatched
            ? createUniquePlaylistName("Recovered Imports")
            : createUniquePlaylistName(importReviewState.title));

    const unresolved = importReviewState.results
        .filter((result) => result.decision !== "accepted")
        .map((result) => ({
            source: result.source,
            matched: result.matched || null,
            decision: result.decision || null,
            playlistName: result.playlistName || importReviewState.playlistName || null
        }));

    const savedUnmatched = importReviewState.fromSavedUnmatched
        ? []
        : loadSavedUnmatched();
    localStorage.setItem(
        "dracj-unmatched-imports",
        JSON.stringify(savedUnmatched.concat(unresolved))
    );

    if (accepted.length) {
        const acceptedByPlaylist = new Map();

        importReviewState.results
            .filter((result) => result.decision === "accepted" && result.matched)
            .forEach((result) => {
                const playlistName = result.playlistName ||
                    fallbackPlaylistName;

                if (!acceptedByPlaylist.has(playlistName)) {
                    acceptedByPlaylist.set(playlistName, []);
                }

                acceptedByPlaylist.get(playlistName).push(result.matched);
            });

        acceptedByPlaylist.forEach((items, playlistName) => {
            const playlistWasCreated = !playlists[playlistName];

            if (!playlists[playlistName]) {
                playlists[playlistName] = [];
            }

            if (playlistWasCreated) {
                recordPlaylistCreated();
            }

            items.forEach((item) => {
                if (!playlists[playlistName].some((existing) => existing.videoId === item.videoId)) {
                    playlists[playlistName].push({
                        videoId: item.videoId,
                        title: item.title,
                        thumbnail: item.thumbnail
                    });
                }
            });
        });

        currentPlaylist = [...acceptedByPlaylist.keys()][0];
        savePlaylists();
        renderPlaylistSelector();
        renderPlaylist();
        updatePlaylistTitle();
    }

    importResultsOverlay.hidden = true;
    importReviewState = null;
    updateUnmatchedButton();
}


function loadSavedUnmatched() {
    try {
        const saved = JSON.parse(
            localStorage.getItem("dracj-unmatched-imports") || "[]"
        );
        return Array.isArray(saved) ? saved : [];
    } catch {
        return [];
    }
}


function openSavedUnmatched() {
    const saved = loadSavedUnmatched();

    if (!saved.length) {
        return;
    }

    importReviewState = {
        title: "Saved Unmatched Tracks",
        fromSavedUnmatched: true,
        results: saved.map((result) => ({
            source: result.source || {},
            matched: result.matched || null,
            decision: result.decision || null,
            playlistName: result.playlistName || null
        }))
    };
    renderImportResults();
}


function updateUnmatchedButton() {
    const count = loadSavedUnmatched().length;
    reviewUnmatchedButton.hidden = count === 0;
    reviewUnmatchedButton.textContent = `Review ${count} Saved Unmatched Track${count === 1 ? "" : "s"}`;
}


function createImportResultTrack(thumbnail, title, subtitle, label) {
    const track = document.createElement("div");
    track.className = "importResultTrack";

    const image = document.createElement("img");
    image.src = normalizeArtworkUrl(thumbnail);
    image.alt = `${label} thumbnail`;
    image.loading = "lazy";
    track.appendChild(image);

    const text = document.createElement("div");
    const titleElement = document.createElement("strong");
    titleElement.textContent = title;
    const subtitleElement = document.createElement("span");
    subtitleElement.textContent = subtitle;
    text.append(titleElement, subtitleElement);
    track.appendChild(text);

    return track;
}


function normalizeArtworkUrl(value) {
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


function setImportLoading(isLoading) {
    playlistUrlInput.disabled =
        isLoading;

    cancelImportButton.disabled =
        isLoading;

    confirmImportButton.disabled =
        isLoading;

    confirmImportButton.textContent =
        isLoading
            ? "Importing..."
            : "Import Playlist";
}


function showImportMessage(
    message,
    success = false
) {
    importMessage.textContent = message;

    importMessage.classList.add(
        "visible"
    );

    importMessage.classList.toggle(
        "success",
        success
    );
}


function clearImportMessage() {
    importMessage.textContent = "";

    importMessage.classList.remove(
        "visible",
        "success"
    );
}


function createUniquePlaylistName(
    originalName
) {
    const baseName =
        originalName.trim() ||
        "Imported Playlist";

    if (!playlists[baseName]) {
        return baseName;
    }

    let number = 2;

    while (
        playlists[
            `${baseName} (${number})`
        ]
    ) {
        number++;
    }

    return `${baseName} (${number})`;
}


/* ============================================================
   START APPLICATION
============================================================ */

loadPlaylists();
updateUnmatchedButton();
