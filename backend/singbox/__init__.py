"""sing-box configuration and per-instance process management."""

from .manager import SingboxError, SingboxManager


def _manager_data_dir():
    from .. import database as db

    return db.DATA_DIR


singbox_manager = SingboxManager(_manager_data_dir)
