# AO Web Chat - Frontend

A web-based chat client for Anarchy Online built with Vue 3, Vuetify and Vite.

## Features

### Configurable Tab Messages
Manage multiple custom chat tabs and tailor message routing to suit your playstyle:
- **Create New Tabs**: Click the **`+` (plus)** icon next to the tab list to add a new tab.
- **Configure Tabs**: Click the **gear icon** (`mdi-cog`) floating in the top-right corner of the tab content area to open the **Tab Settings** modal.
- **Rename Tabs**: Enter a custom label in the **Tab Name** field.
- **Message Type Filtering**: Toggle individual message categories on or off for each tab:
  - **System Messages**: Server notices, system alerts, and default status output.
  - **Public Channels**: Vicinity chat, tower battle announcements, and public broadcast channels.
  - **Org Messages**: Organization channel chat.
  - **Private Channels**: Custom player-hosted private chat groups.
  - **Tells**: Direct private messages sent to or received from other players.
  - **Buddy Notifications**: Buddy logon, logoff, and status updates.
- **Delete Tabs**: Delete unwanted tabs by clicking **Delete Tab** in the Tab Settings modal (the last remaining tab cannot be deleted).
- **Persistent Settings**: All custom tabs, names, and filter configurations are saved in the browser's `localStorage` (`aochat_tabs_config`) and restored automatically across sessions.

#### Default Tab Presets
When launching the client for the first time, four standard tabs are pre-configured:
| Tab Name | Enabled Message Types |
| :--- | :--- |
| **General** | System Messages, Public Channels, Org Messages, Private Channels, Tells, Buddy Notifications |
| **Tells** | Tells only |
| **Org** | Org Messages only |
| **Buddy Log** | Buddy Notifications only |

---

### Additional Features
- **Server Selection**: Log in to any chat server the backend lists (RK5, RK2019); the last server used is remembered.
- **Character Selection**: Choose from available characters on your account upon connecting.
- **Buddy List Management**: Real-time buddy list tracking online/offline status with add and remove functionality.
- **Rich Text & Blob Popups**: Formatted item/script blob popups and colored chat messages adhering to Anarchy Online chat standards.
- **Chat Input & History**: Input bar with command handling, channel switching, and keyboard navigation.

### Reconnecting
If the connection to the backend drops after you've logged in, the status shows **Reconnecting...** and the client resumes the same chat server session, so your character stays logged in:
- **Retries:** after 1, 2, 4, 8, 15 and 30 seconds, then every 30 seconds, until the backend's resume window ends. It retries at once when the browser comes back online.
- **No answer:** if the keepalive gets no answer within 30 seconds, the client closes the connection with code `4000` and resumes on a new one.
- **Replay:** the backend replays the packets you missed, and the chat window shows how many. Lines from replayed packets are marked ↻; their time is when they were replayed. Up to about 30 seconds of packets from just before the drop may show twice.
- **Full buffer:** if more arrived than the backend could hold, the oldest were dropped and the chat window says how many.
- **Sending:** messages can't be sent while reconnecting; the chat window says so. Messages sent into a connection that had already died are lost.
- **What ends it:** logging out, closing or reloading the page, a drop before login, or the backend ending the session ends it for good.

---

## Project Setup

Requires Node.js 24.

```bash
npm ci
```

The app reads the backend's WebSocket URL from `VUE_APP_WEBSOCKET_URL` when it is built or served, for example `wss://aochat-api.jkbff.com/connect`. Set it in the environment or in a `.env.local` file; production builds fail without it.

### Development server with hot reload
```bash
npm run serve
```

### Production build into `dist`
```bash
npm run build
```

### Serve the production build locally
```bash
npm run preview
```

### Lints and fixes files
```bash
npm run lint
```

### Unit tests
```bash
npm test
```

### Customize Configuration
See the [Vite configuration reference](https://vite.dev/config/).
