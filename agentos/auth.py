"""演示登录：固定账号 + 内存令牌。只为教学演示，不是生产认证。

为什么要有它：Web 层的身份（员工编号、租户、角色）只能来自登录令牌，
不能让浏览器在请求体里自己声明"我是谁"。
"""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hmac
import secrets

from fastapi import Depends, Header, HTTPException, Request

from .control_plane import identity
from .domain import Subject

DEMO_PASSWORD = 'agentos-demo'
TOKEN_LIFETIME = timedelta(hours=8)

# 演示账号。租户和业务角色以 control_plane.identity 为准；
# ADM-001 不在身份目录里，单独给出。
DEMO_ACCOUNTS = ['EMP-001', 'MGR-001', 'EMP-OTHER', 'ADM-001']


def user_for(user_id):
    """把账号翻译成 User（就是 domain.Subject：user_id、tenant_id、roles）。"""
    if user_id == 'ADM-001':
        return Subject(user_id='ADM-001', tenant_id='platform', roles=['admin'])
    return identity(user_id)


def check_password(user_id, password):
    """账号存在且密码正确时返回 True。用 compare_digest 防止按耗时猜密码。"""
    if user_id not in DEMO_ACCOUNTS:
        return False
    return hmac.compare_digest(password.encode(), DEMO_PASSWORD.encode())


@dataclass
class Session:
    """一个登录会话：属于哪个用户、什么时候过期。"""
    user: Subject
    expires_at: datetime


class TokenStore:
    """服务端内存里的令牌表。进程重启后全部失效（演示用，够了）。"""

    def __init__(self):
        self.sessions = {}

    def issue(self, user):
        """登录成功时发一个新令牌。"""
        token = secrets.token_urlsafe(32)
        expires_at = datetime.now(timezone.utc) + TOKEN_LIFETIME
        self.sessions[token] = Session(user=user, expires_at=expires_at)
        return token

    def lookup(self, token):
        """令牌有效时返回 User，无效或过期返回 None（过期的顺手删掉）。"""
        session = self.sessions.get(token)
        if session is None:
            return None
        if session.expires_at <= datetime.now(timezone.utc):
            self.sessions.pop(token, None)
            return None
        return session.user

    def revoke(self, token):
        """退出登录：删除令牌。"""
        self.sessions.pop(token, None)


def unauthorized(reason):
    return HTTPException(
        status_code=401,
        detail=reason,
        headers={'WWW-Authenticate': 'Bearer'},
    )


def bearer_token(authorization: str | None = Header(default=None)):
    """从请求头 `Authorization: Bearer <token>` 里取出令牌；没有就 401。"""
    if not authorization:
        raise unauthorized('not logged in')
    scheme, _, token = authorization.partition(' ')
    if scheme.lower() != 'bearer' or not token.strip():
        raise unauthorized('not logged in')
    return token.strip()


def current_user(request: Request, token: str = Depends(bearer_token)):
    """FastAPI 依赖：返回当前登录用户。令牌无效或过期时 401。"""
    user = request.app.state.tokens.lookup(token)
    if user is None:
        raise unauthorized('invalid or expired token')
    return user


def require_role(*roles):
    """生成一个 FastAPI 依赖：当前用户至少要有其中一个角色，否则 403。

    用法：`user: Subject = Depends(require_role('manager'))`
    """
    def dependency(user: Subject = Depends(current_user)):
        if not set(roles) & set(user.roles):
            raise HTTPException(status_code=403, detail='role denied')
        return user
    return dependency
