# 部署到 Hugging Face Spaces

在线 Demo 让别人不用安装就能体验。Hugging Face Spaces 的免费档可以直接运行本项目的 Dockerfile。

## 步骤

1. 登录 https://huggingface.co ，点右上角头像 → New Space。
2. Space name 填 `enterprise-agentos-demo`，SDK 选 **Docker**，模板选 Blank，可见性选 Public，点 Create Space。
3. 在本项目根目录执行（把 `<你的用户名>` 换成 Hugging Face 用户名）：

   ```bash
   git clone https://huggingface.co/spaces/<你的用户名>/enterprise-agentos-demo hf-space
   cp deploy/huggingface/README.md hf-space/README.md
   cp -R Dockerfile requirements.txt requirements-web.txt agentos web policies hf-space/
   cd hf-space
   git add -A && git commit -m "Deploy demo" && git push
   ```

   推送时用户名填 Hugging Face 用户名，密码填访问令牌（在 Settings → Access Tokens 里创建，权限选 Write）。

4. 在 Space 页面点 Settings → Variables and secrets → New variable，添加：

   | 名称 | 值 | 作用 |
   |---|---|---|
   | `AGENTOS_DEMO_RESET_MINUTES` | `30` | 每 30 分钟清空演示数据 |

5. 等构建完成（一两分钟），Space 页面上就能看到登录页。

## 为什么要定时清空

所有访客共用一个数据库，演示预算只有 2000 元。不清空的话，前几位访客用完预算后，
后面的人提交什么都会被拒绝。开启后登录页会显示一行提示，告诉访客数据会定时清空。

## 更新 Demo

代码有改动后，重新执行第 3 步里的 `cp` 和 `git push` 即可。
