"""Exceptions raised by the local license and kernel modules."""

from __future__ import annotations


class LicenseError(RuntimeError):
    """A license operation failed (upstream, crypto, or local state)."""


class ProvisionBusyError(LicenseError):
    """Another kernel provisioning operation is already running."""


class KernelBusyError(LicenseError):
    """A kernel cannot be changed while a profile is using it."""


class ClaimError(LicenseError):
    """A GitHub claim operation failed."""
