"""
Antigravity Python SDK (google-antigravity) を用いて、
Studio から話題リスト抽出・記事執筆を直接実行するランナー。
"""

import argparse
import asyncio
import os
import sys
from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig

YNP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RULES_PATH = os.path.join(YNP_ROOT, ".agents", "rules", "editorial-policy.md")
SKILLS_DIR = os.path.join(YNP_ROOT, ".agents", "skills")
ENV_PATH = os.path.join(YNP_ROOT, ".env")


def load_dotenv() -> None:
    if not os.path.isfile(ENV_PATH):
        return
    with open(ENV_PATH, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


def load_system_instructions() -> str:
    base = (
        "あなたは『ゆうぎり高校非公式新聞部（yg-newsportal）』の編集記者エージェントです。\n"
        "作業ディレクトリ内の .agents/skills/write-news-article/SKILL.md と docs/glossary.yaml、"
        "src/content.config.ts を遵守して、要求されたタスクを正確に完了させてください。"
    )
    if os.path.isfile(RULES_PATH):
        with open(RULES_PATH, "r", encoding="utf-8") as f:
            base += "\n\n" + f.read()
    return base


async def run_prompt(prompt: str) -> None:
    config = LocalAgentConfig(
        system_instructions=load_system_instructions(),
        capabilities=CapabilitiesConfig(),
        workspaces=[YNP_ROOT],
        skills_paths=[SKILLS_DIR] if os.path.isdir(SKILLS_DIR) else None,
    )
    async with Agent(config) as agent:
        response = await agent.chat(prompt)
        async for token in response:
            sys.stdout.write(token)
            sys.stdout.flush()
        print()


def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(description="Run an Antigravity agent task for yg-newsportal")
    parser.add_argument("--prompt", default=None, help="プロンプト文字列")
    parser.add_argument("--prompt-file", default=None, help="プロンプトを記載したUTF-8ファイルパス")
    args = parser.parse_args()

    if args.prompt_file:
        with open(args.prompt_file, "r", encoding="utf-8") as f:
            prompt = f.read().strip()
    elif args.prompt:
        prompt = args.prompt.strip()
    else:
        prompt = sys.stdin.read().strip()

    if not prompt:
        print("[error] prompt is empty", file=sys.stderr)
        sys.exit(1)

    asyncio.run(run_prompt(prompt))


if __name__ == "__main__":
    main()
