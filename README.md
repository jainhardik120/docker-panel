# Docker Panel

A GNOME Shell extension that manages Docker from the top bar: containers, Compose
projects, images and volumes, with live CPU and memory use.

<p>
  <img src="docs/containers.png" width="400" alt="The panel under the top bar, listing containers with CPU and memory use and an open Compose project">
  <img src="docs/details.png" width="400" alt="An open container with action buttons, CPU and memory graphs, details and top processes">
</p>

- **Containers:** start, stop, restart, pause and remove, one at a time or a whole Compose
  project. See CPU and memory graphs, ports, networks, mounts and top processes.
- **Terminal:** open logs or a shell in the terminal you choose.
- **Copy:** IDs, ports, `docker inspect` output, or a rebuilt `docker run` command.
- **Images and volumes:** see sizes and what is in use, pull, remove, and prune unused images.
- **Light on the desktop:** Docker work never blocks GNOME Shell, and usage is only collected
  while the panel is open.

Needs GNOME Shell 51, Docker 23 or newer, and a user who may use Docker without
`sudo` (`sudo usermod -aG docker $USER`, then log in again).

## Install

    ./install.sh

Then log out and back in. On Wayland, GNOME only loads new extension code at login.

**Update:** pull or edit the code, run `./install.sh` again, log out and back in.

**Remove:** `gnome-extensions uninstall docker-panel@jainhardik120`

## More screenshots

| Images and volumes | Search | Prune asks first |
| --- | --- | --- |
| <img src="docs/storage.png" width="270" alt="Images and volumes with sizes and whether they are in use"> | <img src="docs/search.png" width="270" alt="Searching for shop finds containers, an image and volumes"> | <img src="docs/prune.png" width="270" alt="The footer asks before deleting 2 unused images"> |

All screenshots show sample data.

## Terminal setup

<img src="docs/preferences.png" width="480" alt="Preferences with the list of detected terminals, the command that will run and a Test button">

Logs, Shell and "Open shell here" open a terminal. Choose it in the preferences (the
button next to the search field). The window shows the exact command and has a Test button.

| Choice | What happens |
| --- | --- |
| System default | Uses `xdg-terminal-exec`. If that is Warp, the Warp method below is used. |
| A detected terminal | Ptyxis, Console, GNOME Terminal, Ghostty, kitty, Alacritty, WezTerm, foot, Konsole, Tilix, Xfce Terminal, Terminator, XTerm |
| Warp | See below |
| Custom command | `{command}` is replaced with the Docker command, e.g. `my-terminal -e {command}`. Without it, the command goes at the end. Inside quotes it becomes one string: `foo -c "{command}; read"`. |

**Warp** cannot take a command directly. The extension writes a
[Tab Config](https://docs.warp.dev/terminal/windows/tab-configs) and opens
`warp://tab_config/docker_panel`. The files are `docker_panel*.toml` in
`~/.local/share/warp-terminal/tab_configs/` (`warp-oss` for a self-built Warp). They also
appear in Warp's `+` menu, are replaced on use, and can be deleted at any time. Finish
Warp's welcome screen once before using it here.

## Good to know

- **Prune** deletes every image that no container uses, not only untagged ones, like
  `docker image prune -a`. Volumes are never pruned.
- Only containers with a `com.docker.compose.project` label are grouped.
- "Open shell here" on a volume starts a temporary `busybox` container with the volume at
  `/volume`. Docker downloads `busybox` the first time.
- "Copy run command" is rebuilt from the container's settings and includes its
  environment variables, which may hold passwords. Check it before sharing.
- When Docker is stopped, the panel waits. "Try again" can start it, because Docker's
  systemd socket starts the service on the first connection.
- Rootless Docker: set the socket with

      gsettings --schemadir ~/.local/share/gnome-shell/extensions/docker-panel@jainhardik120/schemas \
        set org.gnome.shell.extensions.docker-panel socket-path "$XDG_RUNTIME_DIR/docker.sock"

## Development

`extension/lib/`: `engine.js` is the Docker API client, `store.js` holds the state and follows
events, `model.js`, `format.js` and `runCommand.js` are pure functions, `terminal.js` opens
terminals, and `panel.js`, `containerRows.js`, `storageRows.js` and `widgets.js` are the UI.

    gjs -m tests/unit.js                  # pure functions
    cd tests/session
    ./run.sh daemon && ./populate.sh      # throwaway Docker daemon in a container
    ./run.sh shell                        # separate headless GNOME session
    ./actions.sh && ./lifecycle.sh        # every action; failures and leaks
    ./screenshots.sh                      # retake the pictures in docs/
    ./run.sh stop

`./run.sh window` opens an interactive test session in a window, but against your **real**
Docker. The other modes never touch the real session or real Docker data. Do not install
`driver@docker-panel.test` in a real session: it runs any code sent to it.

Logs: `journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i docker`

## License

[MIT](LICENSE)
