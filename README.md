# Sieben

Discord music bot built with [discord.js](https://github.com/discordjs/discord.js) and [discord-player](https://github.com/androz2091/discord-player), supporting playback from YouTube, Spotify, and SoundCloud.

## Features
- Play tracks and playlists from YouTube, Spotify, and SoundCloud
- Full queue management (`!play`, `!skip`, `!stop`, `!queue`)
- Playback and repeat controls (`!pause`, `!resume`, `!loop off|track|queue`, `!nowplaying`)
- Built-in FFmpeg bundling via `ffmpeg-static`
- Optional voice connection and DAVE protocol diagnostics via debug flags

## Prerequisites
- [Node.js](https://nodejs.org) (v18 or higher)
- A Discord Bot Token from the [Discord Developer Portal](https://discord.com/developers/home) with the **Message Content Intent** enabled

## Setup
1. Clone the repository:
   ```bash
   git clone https://github.com/Z1vvs/sieben.git
   cd sieben
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Create a `.env` file in the root directory:
   ```env
   DISCORD_TOKEN=your_discord_bot_token
   DEBUG=false
   VOICE_DEBUG=false
   ```

4. Start the bot:
   ```bash
   node index.js
   ```

## Commands
| Command | Alias | Description |
| :--- | :--- | :--- |
| `!play <song or URL>` | — | Play a song or playlist |
| `!pause` | — | Pause the current track |
| `!resume` | — | Resume playback |
| `!skip` | — | Skip the current track |
| `!stop` | — | Stop playback and clear the queue |
| `!loop <off\|track\|queue>` | — | Configure repeat mode |
| `!queue` | — | Display upcoming tracks |
| `!nowplaying` | `!np` | Show details for the current track |
| `!help` | — | Display the command list |

## Environment Variables
| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `DISCORD_TOKEN` | Yes | — | Your Discord bot token |
| `DEBUG` | No | `false` | Set to `true` or `1` to enable general debug logs |
| `VOICE_DEBUG` | No | `false` | Set to `true` or `1` (with `DEBUG` enabled) to log voice, UDP, and DAVE session diagnostics |

## License
This project is licensed under the [MIT License](LICENSE).
