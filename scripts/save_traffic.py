"""保存 GitHub 仓库的访问数据。

GitHub 的 Insights → Traffic 只保留最近 14 天。想看长期趋势（哪个渠道带来了访问、
发帖之后有没有效果），需要自己定期存一份。建议每周运行一次：

    python scripts/save_traffic.py

需要已登录的 GitHub 命令行工具（gh），并且对仓库有写权限。
数据保存在 traffic/ 目录下，按日期命名；这个目录不会提交到仓库。
"""
from datetime import date
from pathlib import Path
import json
import subprocess
import sys

REPO = 'yuhaotai666-dot/agent-governance-reference'
ENDPOINTS = {
    'views': 'traffic/views',                  # 每天的访问次数和独立访客数
    'clones': 'traffic/clones',                # 每天的克隆次数
    'referrers': 'traffic/popular/referrers',  # 访客从哪些网站来
    'paths': 'traffic/popular/paths',          # 访客看得最多的页面
}


def fetch(endpoint):
    """调用 gh api 读一个接口，返回解析后的 JSON。"""
    result = subprocess.run(
        ['gh', 'api', f'repos/{REPO}/{endpoint}'.rstrip('/')],
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        sys.exit(f'读取 {endpoint} 失败：{result.stderr.strip()}')
    return json.loads(result.stdout)


def main():
    snapshot = {name: fetch(endpoint) for name, endpoint in ENDPOINTS.items()}
    repo = fetch('')  # 仓库本身的信息里有 Star 和 Fork 数
    snapshot['stars'] = repo['stargazers_count']
    snapshot['forks'] = repo['forks_count']

    folder = Path(__file__).resolve().parent.parent / 'traffic'
    folder.mkdir(exist_ok=True)
    target = folder / f'{date.today().isoformat()}.json'
    target.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding='utf-8')

    views = snapshot['views']
    print(f'已保存到 {target}')
    print(f"最近 14 天：访问 {views['count']} 次，独立访客 {views['uniques']} 人，"
          f"克隆 {snapshot['clones']['count']} 次，Star {snapshot['stars']} 个")
    for row in snapshot['referrers'][:5]:
        print(f"  来源 {row['referrer']}: {row['count']} 次访问，{row['uniques']} 人")


if __name__ == '__main__':
    main()
