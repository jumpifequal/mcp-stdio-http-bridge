import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk
from urllib.parse import urlsplit


BRIDGE_DIR = Path(__file__).resolve().parent
BRIDGE_SCRIPT = BRIDGE_DIR / "mcp-stdio-http-bridge.mjs"
STATE_DIR = BRIDGE_DIR / ".bridge-disabled"
CONFIG_NAME = "claude_desktop_config.json"
AUTO_CONFIG = "Rilevamento automatico"


def app_data_folder(variable, default):
    return Path(os.environ.get(variable) or Path.home() / "AppData" / default)


def find_configs():
    roaming = app_data_folder("APPDATA", "Roaming")
    local = app_data_folder("LOCALAPPDATA", "Local")
    candidates = [
        local / "Claude-Data" / CONFIG_NAME,
        roaming / "Claude" / CONFIG_NAME,
        local / "Claude" / CONFIG_NAME,
        local / "Claude-3p" / CONFIG_NAME,
        roaming / "Claude-3p" / CONFIG_NAME,
    ]
    for package in ("Claude_*", "AnthropicPBC.Claude_*"):
        for folder, suffix in (("Claude-Data", CONFIG_NAME),
                               ("Packages", f"LocalCache/Roaming/Claude/{CONFIG_NAME}")):
            try:
                candidates.extend(sorted((local / folder).glob(f"{package}/{suffix}")))
            except OSError:
                continue
    available = []
    for path in dict.fromkeys(candidates):
        try:
            if path.is_file():
                available.append(path)
        except OSError:
            continue
    available.sort(key=lambda path: (profile_activity(path), local / "Claude-Data" in path.parents), reverse=True)
    return available


def profile_activity(path):
    logs = path.parent / "logs"
    latest = 0
    for candidate in (path, logs / "main.log", logs / "mcp.log"):
        try:
            latest = max(latest, candidate.stat().st_mtime_ns)
        except OSError:
            continue
    return latest


def preferences_path():
    return app_data_folder("LOCALAPPDATA", "Local") / "mcp-stdio-http-bridge" / "admin.json"


def remembered_config():
    try:
        path = Path(json.loads(preferences_path().read_bytes())["config_path"])
        return path if path.is_absolute() and path.is_file() else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def remember_config(path):
    preferences = preferences_path()
    preferences.parent.mkdir(parents=True, exist_ok=True)
    file = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=preferences.parent, delete=False)
    temporary = Path(file.name)
    try:
        with file:
            json.dump({"config_path": str(path) if path is not None else None}, file)
        temporary.replace(preferences)
    finally:
        temporary.unlink(missing_ok=True)


def read_servers(config_path):
    config = json.loads(config_path.read_bytes())
    servers = config.get("mcpServers", {}) if isinstance(config, dict) else None
    if not isinstance(servers, dict):
        raise ValueError("Invalid MCP configuration")

    for name in sorted(servers, key=str.casefold):
        entry = servers[name]
        args = entry.get("args") if isinstance(entry, dict) else None
        if not isinstance(args, list):
            continue
        for script, url in zip(args, args[1:]):
            if not isinstance(script, str) or not isinstance(url, str):
                continue
            if not Path(script).is_absolute() or Path(os.path.abspath(script)) != BRIDGE_SCRIPT:
                continue
            if url.lower().startswith(("http://", "https://")):
                env = entry.get("env")
                overrides = {}
                if isinstance(env, dict):
                    overrides = {key: value for key, value in env.items()
                                 if key.startswith("BRIDGE_OAUTH_") and isinstance(value, str)}
                yield name, url, overrides
            break


def marker_for(endpoint):
    return STATE_DIR / hashlib.sha256(endpoint.encode("utf-8")).hexdigest()


def server_status(endpoint):
    return "Disattivato" if marker_for(endpoint).exists() else "Attivo"


class OAuthUrlDialog(simpledialog.Dialog):
    def __init__(self, parent, endpoint):
        self.endpoint = endpoint or ""
        super().__init__(parent, title="Collega OAuth")

    def body(self, frame):
        ttk.Label(frame, text="URL HTTPS del server MCP").pack(anchor="w", pady=(0, 5))
        self.entry = ttk.Entry(frame, width=62)
        self.entry.pack(fill="x")
        self.entry.insert(0, self.endpoint)
        self.entry.selection_range(0, tk.END)
        return self.entry

    def buttonbox(self):
        self.entry.master.pack_configure(fill="x", expand=True, anchor="n", padx=14, pady=10)
        super().buttonbox()
        self.resizable(True, True)
        self.update_idletasks()
        self.minsize(320, self.winfo_reqheight())

    def apply(self):
        self.result = self.entry.get()


class AdminWindow:
    def __init__(self, root, config_path):
        self.root = root
        self.config_override = config_path or remembered_config()
        self.config_path = None
        self.rows = {}
        self.process = None
        root.title("MCP Bridge - Pannello di amministrazione")
        root.geometry("700x480")
        root.minsize(570, 360)
        root.protocol("WM_DELETE_WINDOW", self.close)

        panel = ttk.Frame(root, padding=16)
        panel.pack(fill="both", expand=True)
        ttk.Label(panel, text="Server MCP di Claude Desktop").pack(anchor="w", pady=(0, 8))

        config_bar = ttk.Frame(panel)
        config_bar.pack(fill="x", pady=(0, 8))
        ttk.Button(config_bar, text="Scegli file…", command=self.choose_config).pack(side="right", padx=(6, 0))
        self.config_selector = ttk.Combobox(config_bar, state="readonly")
        self.config_selector.pack(side="left", fill="x", expand=True)
        self.config_selector.bind("<<ComboboxSelected>>", self.select_config)

        listing = ttk.Frame(panel)
        listing.pack(fill="both", expand=True)
        self.servers = ttk.Treeview(listing, columns=("name", "state"), show="headings", selectmode="extended")
        self.servers.heading("name", text="Server MCP")
        self.servers.heading("state", text="Stato nel bridge")
        self.servers.column("name", width=360)
        self.servers.column("state", width=190)
        scroll = ttk.Scrollbar(listing, orient="vertical", command=self.servers.yview)
        self.servers.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        self.servers.pack(fill="both", expand=True)
        self.servers.bind("<<TreeviewSelect>>", lambda _event: self.update_actions())

        actions = ttk.Frame(panel)
        actions.pack(fill="x", pady=(12, 6))
        self.disable = ttk.Button(actions, text="Disattiva", command=lambda: self.set_disabled(True))
        self.enable = ttk.Button(actions, text="Riattiva", command=lambda: self.set_disabled(False))
        for button in (self.disable, self.enable, ttk.Button(actions, text="Ricarica", command=self.reload)):
            button.pack(side="left", padx=(0, 6))
        self.oauth = ttk.Button(actions, text="Collega OAuth…", command=self.connect_oauth)
        self.oauth.pack(side="right")

        self.status = tk.StringVar()
        self.oauth_status = tk.StringVar()
        ttk.Label(panel, textvariable=self.status, wraplength=530).pack(anchor="w")
        ttk.Label(panel, textvariable=self.oauth_status, wraplength=530).pack(anchor="w", pady=(4, 0))
        self.reload()

    def choose_config(self):
        options = {}
        if self.config_path is not None:
            options["initialdir"] = str(self.config_path.parent)
        path = filedialog.askopenfilename(parent=self.root, title="Scegli la configurazione di Claude Desktop",
                                          filetypes=[("Configurazione JSON", "*.json"), ("Tutti i file", "*")], **options)
        if path:
            self.use_config(Path(path))

    def use_config(self, path):
        if path is not None:
            try:
                list(read_servers(path))
            except (OSError, ValueError):
                self.config_selector.set(str(self.config_path) if self.config_path else AUTO_CONFIG)
                messagebox.showerror("Configurazione Claude Desktop", "Impossibile leggere il file JSON selezionato.",
                                     parent=self.root)
                return
        self.config_override = path
        self.reload()
        try:
            remember_config(path)
        except OSError:
            self.status.set("Impostazione applicata per questa sessione. Impossibile salvarla per il prossimo avvio.")

    def select_config(self, _event):
        self.use_config(None if self.config_selector.current() == 0 else Path(self.config_selector.get()))

    def reload(self):
        candidates = find_configs()
        self.config_path = self.config_override
        servers = []
        sources = [self.config_override] if self.config_override is not None else candidates
        for path in sources:
            try:
                servers = list(read_servers(path))
            except (OSError, ValueError):
                continue
            self.config_path = path
            self.status.set("Attivo indica che il bridge consente la connessione."
                            if servers else "Nessun server configurato per questa installazione del bridge.")
            break
        else:
            if self.config_override is not None or candidates:
                self.status.set("Impossibile leggere la configurazione di Claude Desktop.")
            else:
                self.status.set("Configurazione non trovata. Usa Scegli file…")

        if self.config_path is not None and self.config_path not in candidates:
            candidates.insert(0, self.config_path)
        self.config_selector.configure(values=[AUTO_CONFIG, *(str(path) for path in candidates)])
        self.config_selector.set(str(self.config_path) if self.config_path else AUTO_CONFIG)

        selected = {self.rows[item][0] for item in self.servers.selection()}
        self.servers.delete(*self.servers.get_children())
        self.rows.clear()
        for name, endpoint, overrides in servers:
            item = self.servers.insert("", "end", values=(name, server_status(endpoint)))
            self.rows[item] = (name, endpoint, overrides)
            if name in selected:
                self.servers.selection_add(item)
        self.update_actions()

    def update_actions(self):
        states = {self.servers.set(item, "state") for item in self.servers.selection()}
        self.disable.configure(state="normal" if "Attivo" in states else "disabled")
        self.enable.configure(state="normal" if "Disattivato" in states else "disabled")

    def set_disabled(self, disabled):
        failed = 0
        for endpoint in {self.rows[item][1] for item in self.servers.selection()}:
            marker = marker_for(endpoint)
            try:
                if disabled:
                    STATE_DIR.mkdir(exist_ok=True)
                    marker.touch(exist_ok=True)
                else:
                    marker.unlink(missing_ok=True)
            except OSError:
                failed += 1
        for item, (_, endpoint, _) in self.rows.items():
            self.servers.set(item, "state", server_status(endpoint))
        self.update_actions()
        if failed:
            self.status.set(f"Salvataggio fallito per {failed} endpoint. Controlla i permessi della cartella del bridge.")
        else:
            self.status.set("Modifica salvata. Se Claude mostra il vecchio catalogo, riavvialo.")

    def connect_oauth(self):
        selected = self.servers.selection()
        _, endpoint, overrides = self.rows[selected[0]] if len(selected) == 1 else ("", None, {})
        url = OAuthUrlDialog(self.root, endpoint).result
        if url is None:
            return
        url = url.strip()
        try:
            parsed = urlsplit(url)
            valid = parsed.scheme == "https" and parsed.hostname and parsed.username is None
        except ValueError:
            valid = False
        if not valid:
            messagebox.showerror("Collega OAuth", "Inserisci un URL HTTPS valido.", parent=self.root)
            return
        node = shutil.which("node.exe")
        if node is None:
            self.finish_oauth("Per OAuth serve Node.js 20 o successivo.")
            return

        env = {**os.environ, **(overrides if url == endpoint else {})}

        def login():
            self.oauth_status.set("Completa l’accesso OAuth nel browser.")
            self.run_command([node, str(BRIDGE_SCRIPT), "login", url], self.finish_oauth_command, env=env)

        def checked(code, _output):
            if code == 0:
                login()
            elif code == 2:
                self.finish_oauth("Per OAuth serve Node.js 20 o successivo.")
            else:
                npm = shutil.which("npm.cmd")
                if npm is None:
                    self.finish_oauth("npm è necessario per installare le dipendenze OAuth.")
                    return
                self.oauth_status.set("Installazione delle dipendenze OAuth…")

                def installed(install_code, output):
                    if install_code == 0:
                        login()
                    else:
                        self.finish_oauth("Installazione delle dipendenze OAuth fallita.", output)

                self.run_command([npm, "ci", "--ignore-scripts", "--no-fund", "--no-audit"], installed)

        self.oauth.configure(state="disabled")
        self.oauth_status.set("Verifica delle dipendenze OAuth…")
        probe = ("if (Number(process.versions.node.split('.')[0]) < 20) process.exit(2);"
                 "Promise.all([import('@modelcontextprotocol/client'), import('proper-lockfile')])"
                 ".catch(() => { process.exitCode = 1 })")
        self.run_command([node, "-e", probe], checked)

    def run_command(self, command, finished, *, env=None):
        try:
            self.output = tempfile.TemporaryFile()
            self.process = subprocess.Popen(
                command, cwd=BRIDGE_DIR, env=env, stdin=subprocess.DEVNULL,
                stdout=self.output, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except OSError as error:
            if hasattr(self, "output"):
                self.output.close()
            self.finish_oauth("Impossibile avviare il comando OAuth.", str(error))
            return

        def poll():
            code = self.process.poll()
            if code is None:
                self.root.after(200, poll)
                return
            self.process = None
            with self.output as output:
                size = output.seek(0, os.SEEK_END)
                output.seek(max(0, size - 1500))
                details = output.read().decode("utf-8", errors="replace").strip()
            finished(code, details)

        self.root.after(200, poll)

    def finish_oauth_command(self, code, output):
        if code == 0:
            self.oauth_status.set("Credenziali OAuth salvate.")
            self.oauth.configure(state="normal")
        else:
            self.finish_oauth("Accesso OAuth non completato.", output)

    def finish_oauth(self, error, details=""):
        self.oauth.configure(state="normal")
        self.oauth_status.set(error)
        messagebox.showerror("Collega OAuth", f"{error}\n\n{details}".strip(), parent=self.root)

    def close(self):
        if self.process is not None:
            self.process.terminate()
            self.output.close()
        self.root.destroy()


def main():
    parser = argparse.ArgumentParser(description="Pannello di amministrazione del bridge MCP")
    parser.add_argument("--config", type=lambda path: Path(path).absolute())
    args = parser.parse_args()
    root = tk.Tk()
    AdminWindow(root, args.config)
    root.mainloop()


if __name__ == "__main__":
    main()
