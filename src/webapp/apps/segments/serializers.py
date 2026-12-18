import re

from functools import cached_property

from rest_framework import serializers

from apps.shared.serializers import UserSerializer
from apps.organizations.models import ServiceArea
from apps.segments.models import Segment, Route, ChainUp


class SegmentSerializer(serializers.ModelSerializer):
    area = serializers.SerializerMethodField()

    class Meta:
        model = Segment
        # fields = "__all__"
        exclude = ["geometry"]

    @cached_property
    def _segment_to_area(self):
        # Create map with all SAs to avoid N+1 query
        # DBC22-8066: ids only; whole areas would load every boundary
        mapping = {}
        for area_id, segment_ids in ServiceArea.objects.exclude(parent=None).values_list('id', 'segments'):
            for segment_id in segment_ids:
                mapping.setdefault(int(segment_id), area_id)
        return mapping

    def get_area(self, obj):
        return self._segment_to_area.get(int(obj.id))


class ChainUpSerializer(serializers.ModelSerializer):
    first_reported = serializers.SerializerMethodField()
    user = serializers.SerializerMethodField()

    @cached_property
    def _first_versions(self):
        # Map all first versions to avoid N+1 query
        return {
            chainup.id: chainup
            for chainup in ChainUp.objects.filter(version=0).select_related('user').defer('geometry')
        }

    def get_first_reported(self, obj):
        first_version = obj if obj.version == 0 else self._first_versions[obj.id]
        return {
            'user': UserSerializer(first_version.user).data if first_version.user else None,
            'date': first_version.created,
        }

    def get_user(self, obj):
        return UserSerializer(obj.user).data

    class Meta:
        model = ChainUp
        exclude = ["geometry"]

        # required fields that are filled in by the view on create
        extra_kwargs = {
            field: {'required': False}
            for field in ['id', 'route', 'sorting_order', 'primary_mp', 'secondary_mp', 'secondary_point']
        }


class RouteSerializer(serializers.ModelSerializer):
    sort_key = serializers.SerializerMethodField()

    class Meta:
        model = Route
        fields = "__all__"

    def get_sort_key(self, route):

        if route.name.startswith('Highway '):
            match = re.match(r'^Highway\s+(\d+)(.*)', route.name)
            return f'0-{int(match.group(1)):03}-{match.group(2)}'
        return f'1-0-{route.name}'
