from django.contrib.auth.middleware import LoginRequiredMiddleware as DjangoLoginRequiredMiddleware


class LoginRequiredMiddleware(DjangoLoginRequiredMiddleware):
    '''
    Django's LoginRequiredMiddleware, checking a view's exemption first.

    Django's checks whether the user is signed in before it looks at the
    view, which loads the session for every request. Public views such as the
    Open511 API then send Vary: Cookie (so a shared cache keeps a copy per
    cookie) and delete stale session cookies, though nothing they return
    depends on the session.
    '''

    def process_view(self, request, view_func, view_args, view_kwargs):
        if not getattr(view_func, 'login_required', True):
            return None

        return super().process_view(request, view_func, view_args, view_kwargs)
