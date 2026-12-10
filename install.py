# -*- coding: utf-8 -*-
"""把 ego-background-ops 安装为 DSH skill。

用法（在仓库根目录）:
    python install.py                 # 自动探测 skill 目录并复制
    python install.py --link          # 用目录联接/junction 代替复制（开发模式）
    python install.py --target <dir>  # 强制装到指定目录

只依赖 Python 3.8+ 标准库，零第三方依赖。
"""
import argparse
import datetime
import glob
import json
import os
import shutil
import sys

NAME = "ego-background-ops"
# (repo-relative source, plugin-relative destination)
NATIVE_FILES = (
    ("native/ego-linux/src/chrome.mjs", "runtime/ego-linux/src/chrome.mjs"),
    ("native/ego-linux/src/tabs.mjs", "runtime/ego-linux/src/tabs.mjs"),
    ("native/ego-linux/src/transport.mjs", "runtime/ego-linux/src/transport.mjs"),
    ("native/ego-linux/src/window-fit.mjs", "runtime/ego-linux/src/window-fit.mjs"),
    ("native/ego-linux/src/paths.mjs", "runtime/ego-linux/src/paths.mjs"),
    ("native/lib/index.js", "lib/index.js"),
)


def _home():
    return os.path.expanduser("~")


def _default_targets():
    out = []
    for base in (os.environ.get("DSH_SKILLS"),
                 os.path.join(_home(), ".dsh", "skills"),
                 os.path.join(_home(), ".claude", "skills")):
        if base:
            out.append(os.path.join(base, NAME))
    seen, uniq = set(), []
    for p in out:
        k = os.path.normcase(p)
        if k not in seen:
            seen.add(k)
            uniq.append(p)
    return uniq


def _plugin_roots():
    """Every dsh-ego-browser under the DSH home profiles, newest path first."""
    home = os.environ.get("DSH_HOME") or os.path.join(_home(), ".dsh")
    pattern = os.path.join(home, "profiles", "*", "node_modules", "dsh-ego-browser")
    found = [p for p in glob.glob(pattern) if os.path.isdir(p)]
    return sorted(found, key=lambda p: os.path.getmtime(p), reverse=True)


def _install_native(repo, force=False):
    roots = _plugin_roots()
    if not roots:
        print("没有找到 dsh-ego-browser。先启动一次 DSH 的 ego 浏览器，或把插件装到 profiles/*/node_modules。")
        return False
    ok = True
    for root in roots:
        pkg = os.path.join(root, "package.json")
        version = "?"
        try:
            with open(pkg, encoding="utf-8") as fh:
                version = json.load(fh).get("version", "?")
        except OSError:
            pass
        if version != "0.9.9" and not force:
            print(f"跳过 {root}：版本 {version} 未验证（本补丁针对 0.9.9；确认兼容可加 --force）")
            ok = False
            continue
        src_dir = os.path.join(repo, "native", "ego-linux", "src")
        dst_dir = os.path.join(root, "runtime", "ego-linux", "src")
        if not os.path.isdir(dst_dir):
            print(f"跳过 {root}：找不到 runtime/ego-linux/src")
            ok = False
            continue
        if not os.path.isfile(os.path.join(root, "lib", "index.js")):
            print(f"跳过 {root}：找不到 lib/index.js")
            ok = False
            continue
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        backup = os.path.join(_home(), ".dsh", "skill-backups", f"ego-native-{stamp}")
        os.makedirs(backup, exist_ok=True)
        for rel_src, rel_dst in NATIVE_FILES:
            src = os.path.join(repo, *rel_src.split("/"))
            dst = os.path.join(root, *rel_dst.split("/"))
            if not os.path.isfile(src):
                print(f"  缺少补丁文件：{src}")
                ok = False
                continue
            if os.path.isfile(dst):
                flat = rel_dst.replace("/", "__")
                shutil.copy2(dst, os.path.join(backup, flat))
            shutil.copy2(src, dst)
            print(f"  已打补丁：{dst}")
        print(f"  原文件备份：{backup}")
        print("  需要完全退出并重启 DSH，旧浏览器进程与已加载的插件模块才会换成新代码。")
    return ok


def _relink(src, dst):
    if os.name == "nt":
        import subprocess
        r = subprocess.run(["cmd", "/c", "mklink", "/J", dst, src],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip() or "mklink /J 失败")
    else:
        os.symlink(src, dst, target_is_directory=True)


def _rmtree(path):
    if os.path.islink(path) or not os.path.isdir(path):
        if os.path.lexists(path):
            os.remove(path)
        return
    shutil.rmtree(path)


def _install(src, dst, link):
    if os.path.realpath(src) == os.path.realpath(dst):
        print(f"  已在目标位置（或指向自身）：{dst}")
        return
    if os.path.lexists(dst):
        print(f"  覆盖旧安装：{dst}")
        _rmtree(dst)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if link:
        _relink(src, dst)
        print(f"  已建立目录联接：{dst} -> {src}")
    else:
        shutil.copytree(
            src, dst,
            ignore=shutil.ignore_patterns(
                ".git", "node_modules", ".vscode", ".idea",
                "artifacts", "coverage", "browser.json", "DevToolsActivePort",
                "*.log", "*.tmp", "*.png",
            ),
        )
        print(f"  已复制到：{dst}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="安装 ego-background-ops 为 skill")
    ap.add_argument("--target", help="强制安装到指定目录")
    ap.add_argument("--link", action="store_true", help="用目录联接代替复制")
    ap.add_argument("--native", action="store_true",
                    help="同时给本机 dsh-ego-browser 0.9.9 打原生后台补丁（默认不动插件）")
    ap.add_argument("--force", action="store_true", help="版本不同也强制打原生补丁")
    a = ap.parse_args(argv)

    src = os.path.dirname(os.path.abspath(__file__))
    targets = [a.target] if a.target else _default_targets()
    targets = [t for t in targets if t]

    if not targets:
        print("没有找到 skill 目录。请用 --target 指定，或先安装 DSH / Claude Code。")
        return 1

    for dst in targets:
        try:
            _install(src, dst, a.link)
        except Exception as e:  # noqa: BLE001
            print(f"  安装到 {dst} 失败：{e}")
            continue
        print()
        print("安装完成。")
        print("  列标签：  node tools/bg-ego.mjs --op tabs")
        print("  读页面：  node tools/bg-ego.mjs --op snapshot")
        print("  看窗口：  powershell -NoProfile -ExecutionPolicy Bypass -File tools/winstate.ps1 -Action report")
        if a.native:
            print()
            print("给 dsh-ego-browser 打原生后台补丁：")
            if not _install_native(src, a.force):
                return 1
        return 0

    print("所有候选目录都安装失败。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
