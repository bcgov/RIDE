import threading

from django.contrib.gis.db.models.functions import AsWKB
from django.db import transaction
from django.db.models import Prefetch
from django.db.models.functions import MD5
from django.http import HttpResponse

from rest_framework import permissions, status
from rest_framework.decorators import action
from rest_framework.generics import get_object_or_404
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response
from rest_framework.viewsets import ModelViewSet, ReadOnlyModelViewSet

from ..shared.models import limited_wait
from ..shared.serializers import ReadOnly
from ..users.permissions import IsVerifiedUser, is_verified_user
from .models import Organization, ServiceArea
from .serializers import (
    OrganizationSerializer,
    UserOrganizationSerializer,
    ServiceAreaSerializer,
    ServiceAreaBoundariesSerializer,
)


class OrganizationAPIView(ModelViewSet):
    # prevent loading service area geometries into memory
    queryset = Organization.objects.all().prefetch_related(
        'users',
        Prefetch('service_areas', queryset=ServiceArea.objects.only('id')),
    ).order_by('name')

    serializer_class = OrganizationSerializer
    # unverified users read the list to ask to join one; see get_serializer_class
    permission_classes = [permissions.IsAdminUser | (permissions.IsAuthenticated & ReadOnly)]

    def get_serializer_class(self):
        # DBC22-8073: names only for users in no organization, to pick one;
        # staff can edit organizations (IsAdminUser) so get every field
        user = self.request.user
        if not (user.is_staff or is_verified_user(user)):
            return UserOrganizationSerializer

        return super().get_serializer_class()

    def create(self, request, *args, **kwargs):
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=False)
        if serializer.errors:
            if 'name' in serializer.errors:
                return Response({'error': 'unique_name'}, status=status.HTTP_400_BAD_REQUEST)

            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        self.perform_create(serializer)
        headers = self.get_success_headers(serializer.data)
        return Response(serializer.data, status=status.HTTP_201_CREATED, headers=headers)

    def lock(self):
        '''
        DBC22-8102: one change at a time, until the transaction ends; before
        the organization is loaded.  Adding a user to it waits as well.
        '''
        with limited_wait():
            get_object_or_404(Organization.objects.select_for_update(), pk=self.kwargs['pk'])

    @transaction.atomic
    def update(self, request, *args, **kwargs):
        self.lock()
        partial = kwargs.pop('partial', False)
        instance = self.get_object()

        serializer = self.get_serializer(instance, data=request.data, partial=partial)
        serializer.is_valid(raise_exception=False)
        if serializer.errors:
            if 'name' in serializer.errors:
                return Response({'error': 'unique_name'}, status=status.HTTP_400_BAD_REQUEST)

            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        self.perform_update(serializer)

        if getattr(instance, '_prefetched_objects_cache', None):
            # If 'prefetch_related' has been applied to a queryset, we need to
            # forcibly invalidate the prefetch cache on the instance.
            instance._prefetched_objects_cache = {}

        return Response(serializer.data)

    @transaction.atomic
    def destroy(self, request, *args, **kwargs):
        self.lock()
        instance = self.get_object()

        if instance.users.count() > 0:
            return Response({'error': 'has_users'}, status=status.HTTP_400_BAD_REQUEST)

        self.perform_destroy(instance)
        return Response(status=status.HTTP_204_NO_CONTENT)


def without_unsent_boundaries(view, queryset):
    '''
    DBC22-8066: boundaries are megabytes, and only the boundary actions send
    them.  Parents and children aren't loaded either: the serializers send
    only the parent's id.
    '''

    if view.action in ('boundary', 'boundaries'):
        return queryset

    return queryset.defer('geometry')


# DBC22-8102: the last boundaries JSON built for each list, kept by this process
kept_boundaries = {}
kept_boundaries_lock = threading.Lock()


def boundaries_response(view, request):
    '''
    DBC22-8102: building megabytes of boundaries JSON takes most of a second,
    and boundaries rarely change, so the built JSON is kept.  Every request
    reads a fingerprint of the rows, which takes milliseconds, and rebuilds
    when it differs.  Nothing has to clear the kept copy, so it stays right
    when another pod, the admin or a management command changes an area.
    '''

    queryset = view.get_queryset()
    if request.accepted_renderer.format != 'json':  # the browsable API
        return Response(ServiceAreaBoundariesSerializer(queryset, many=True).data)

    # every field the serializer sends, with the boundary as a digest
    fingerprint = tuple(queryset.annotate(digest=MD5(AsWKB('geometry'))).values_list(
        'id', 'name', 'sortingOrder', 'parent_id', 'digest',
    ))

    # one build at a time: building is CPU bound, so threads gain nothing
    with kept_boundaries_lock:
        kept = kept_boundaries.get(view.basename)
        if kept is None or kept[0] != fingerprint:
            data = ServiceAreaBoundariesSerializer(queryset, many=True).data
            kept = kept_boundaries[view.basename] = (fingerprint, JSONRenderer().render(data))

    return HttpResponse(kept[1], content_type='application/json')


# DBC22-8073: read only; areas decide who may edit events, managed in the Django admin
class ServiceAreaAPIView(ReadOnlyModelViewSet):
    serializer_class = ServiceAreaSerializer
    permission_classes = [IsVerifiedUser]

    def get_queryset(self):
        return without_unsent_boundaries(self, ServiceArea.objects.exclude(parent=None).order_by('sortingOrder'))

    @action(detail=True)
    def boundary(self, request, pk):
        serializer = ServiceAreaBoundariesSerializer(self.get_object())
        return Response(serializer.data)

    @action(detail=False)
    def boundaries(self, request):
        return boundaries_response(self, request)


# DBC22-8073: read only, as service areas
class DistrictAPIView(ReadOnlyModelViewSet):
    serializer_class = ServiceAreaSerializer
    permission_classes = [IsVerifiedUser]

    def get_queryset(self):
        return without_unsent_boundaries(self, ServiceArea.objects.filter(parent=None).order_by('sortingOrder'))

    @action(detail=True)
    def boundary(self, request, pk):
        serializer = ServiceAreaBoundariesSerializer(self.get_object())
        return Response(serializer.data)

    @action(detail=False)
    def boundaries(self, request):
        return boundaries_response(self, request)
