from rest_framework import permissions


class IsApprover(permissions.BasePermission):
    """
    Permission class that allows access only to users with Approver role.
    """

    def has_permission(self, request, view):
        # Check if the user is authenticated
        if not request.user or not request.user.is_authenticated:
            return False

        return hasattr(request.user, 'is_approver') and request.user.is_approver

    def has_object_permission(self, request, view, obj):
        return self.has_permission(request, view)


class IsSuperuser(permissions.BasePermission):
    """
    Permission class that allows access only to superusers.
    """

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated and request.user.is_superuser)

    def has_object_permission(self, request, view, obj):
        return self.has_permission(request, view)


def is_verified_user(user):
    '''
    DBC22-8073: a user an admin has added to an organization, or a superuser
    '''

    if not user or not user.is_authenticated:
        return False

    # cached on the user, which lives for the request
    if not hasattr(user, '_is_verified'):
        user._is_verified = user.is_superuser or user.organizations.exists()

    return user._is_verified


class IsVerifiedUser(permissions.BasePermission):
    '''
    DBC22-8073: the default for RIDE's API; signed in, and in an organization
    or a superuser
    '''

    message = 'Your account has not been added to an organization yet.'

    def has_permission(self, request, view):
        return is_verified_user(request.user)
