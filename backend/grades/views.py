from decimal import Decimal

from django.conf import settings
from django.db import transaction
from django.db.models import Case, CharField, Count, Exists, F, Max, OuterRef, Prefetch, Q, Subquery, Sum, Value, When
from django.db.models.functions import Lower
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import permissions, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response
from rest_framework.views import APIView

from accounts.permissions import IsAdminTeacher, IsAdminTeacherOrReadOnly
from accounts.models import User
from accounts.serializers import UserSerializer
from config.cache import CachedReferenceListMixin
from attendance.models import AttendanceSession
from gamification.models import LevelRule, PointLedger
from gamification.serializers import LevelRuleSerializer, PointLedgerSerializer
from learning_modules.models import Module, ModuleActivity, ModuleActivityAttempt
from learning_modules.serializers import (
    ModuleActivityAttemptSummarySerializer,
    ModuleActivitySerializer,
)
from subjects.access import get_managed_schedule_or_404, managed_schedules_for
from subjects.models import AdultRosterAttestation, SchoolYearSemester, ScheduleStudent, Subject, SubjectSchedule
from subjects.serializers import (
    ScheduleStudentSerializer,
    SchoolYearSemesterSerializer,
    SubjectScheduleSerializer,
)

from .models import (
    FinalGrade,
    GradeCategory,
    GradeCategoryChoices,
    GradeChange,
    GradeItem,
    GradePublication,
    GradeReleasePilot,
    GradeItemSourceType,
    GradingTemplate,
    GradingTemplateItem,
    PeriodGrade,
    StudentCategoryGrade,
    StudentGradeItemScore,
    PublishedStudentGrade,
    SubjectGradingPolicy,
)
from .serializers import (
    FinalGradeSerializer,
    GradeCategorySerializer,
    GradeItemSerializer,
    GradePublicationSerializer,
    GradingTemplateItemSerializer,
    GradingTemplateSerializer,
    PeriodGradeSerializer,
    StudentCategoryGradeSerializer,
    StudentGradeItemScoreSerializer,
    SubjectGradingPolicySerializer,
)
from .history import score_change, score_values
from .publication import build_publication_snapshots, publication_preview, snapshot_digest
from .score_validation import validate_grade_score, validate_score_reason


class StudentGradeOverviewView(APIView):
    def get(self, request):
        if request.user.is_admin_teacher:
            return Response({'detail': 'Student grade overview is only available to students.'}, status=403)
        enrollments = ScheduleStudent.objects.select_related(
            'schedule__subject', 'schedule__school_year_semester__school_year', 'student',
        ).filter(student=request.user, is_active=True, schedule__is_active=True)
        pilot_enrollments = enrollments
        if not settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            pilot_enrollments = pilot_enrollments.filter(schedule__grade_release_pilot__isnull=False)
        pilot_ids = pilot_enrollments.values('schedule_id')
        publications = GradePublication.objects.filter(
            withdrawn_at__isnull=True, schedule_id__in=pilot_ids,
            student_snapshots__student=request.user,
        ).select_related('published_by', 'withdrawn_by').prefetch_related(Prefetch(
            'student_snapshots', queryset=PublishedStudentGrade.objects.filter(student=request.user),
        ))
        release_data = {
            'publications': GradePublicationSerializer(publications, many=True).data,
            'publication_schedules': SubjectScheduleSerializer(
                SubjectSchedule.objects.filter(pk__in=pilot_ids), many=True, context={'request': request},
            ).data,
        }
        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return Response({
                'publications': release_data['publications'], 'drafts_hidden': True,
            }, headers={'Cache-Control': 'no-store'})
        enrollments = enrollments.exclude(schedule_id__in=pilot_ids)
        schedule_ids = enrollments.values_list('schedule_id', flat=True)
        categories = GradeCategory.objects.filter(subject__schedules__id__in=schedule_ids).distinct()
        context = {'request': request}
        return Response({
            **release_data,
            'enrollments': ScheduleStudentSerializer(enrollments, many=True, context=context).data,
            'schedules': SubjectScheduleSerializer(
                SubjectSchedule.objects.filter(id__in=schedule_ids), many=True, context=context,
            ).data,
            'categories': GradeCategorySerializer(categories, many=True, context=context).data,
            'category_grades': StudentCategoryGradeSerializer(
                StudentCategoryGrade.objects.filter(student=request.user, schedule_id__in=schedule_ids), many=True, context=context,
            ).data,
            'period_grades': PeriodGradeSerializer(
                PeriodGrade.objects.filter(student=request.user, schedule_id__in=schedule_ids), many=True, context=context,
            ).data,
            'final_grades': FinalGradeSerializer(
                FinalGrade.objects.filter(student=request.user, schedule_id__in=schedule_ids), many=True, context=context,
            ).data,
            'points': PointLedgerSerializer(PointLedger.objects.filter(student=request.user), many=True, context=context).data,
            'levels': LevelRuleSerializer(LevelRule.objects.all(), many=True, context=context).data,
        }, headers={'Cache-Control': 'no-store'})


class TeacherGradesOverviewView(APIView):
    permission_classes = [IsAdminTeacher]

    def get(self, request):
        limit = bounded_query_int(request.query_params.get('limit'), 12, 50)
        offset = bounded_query_int(request.query_params.get('offset'), 0)
        term = request.query_params.get('term', '').strip()
        search = request.query_params.get('search', '').strip()

        schedules = managed_schedules_for(request.user, SubjectSchedule.objects.select_related(
            'subject', 'school_year_semester__school_year',
        ).filter(is_active=True))
        if term.isdigit():
            schedules = schedules.filter(school_year_semester_id=int(term))
        if search:
            schedules = schedules.filter(
                Q(subject__code__icontains=search)
                | Q(subject__name__icontains=search)
                | Q(section__icontains=search)
                | Q(room__icontains=search)
            )
        schedules = schedules.order_by(
            '-school_year_semester__school_year__start_year',
            'school_year_semester__semester',
            'subject__code',
            'section',
            'id',
        )
        count = schedules.count()
        page = list(schedules[offset:offset + limit])
        schedule_ids = [schedule.id for schedule in page]
        subject_ids = {schedule.subject_id for schedule in page}

        enrollment_counts = grouped_counts(
            ScheduleStudent.objects.filter(schedule_id__in=schedule_ids, is_active=True),
            'schedule_id',
        )
        item_counts = grouped_counts(
            GradeItem.objects.filter(schedule_id__in=schedule_ids),
            'schedule_id',
        )
        pending_counts = {
            row['schedule_id']: row['total'] or 0
            for row in StudentCategoryGrade.objects.filter(
                schedule_id__in=schedule_ids,
                schedule__students__is_active=True, schedule__students__student_id=F('student_id'),
            )
            .values('schedule_id')
            .annotate(total=Sum('pending_item_count'))
        }
        completed_period_counts = grouped_counts(
            PeriodGrade.objects.filter(
                schedule_id__in=schedule_ids,
                completion_status='COMPLETE',
                schedule__students__is_active=True, schedule__students__student_id=F('student_id'),
            ),
            'schedule_id',
        )
        category_rows = list(
            GradeCategory.objects.filter(subject_id__in=subject_ids)
            .values('subject_id', 'grading_period', 'weight')
        )

        results = []
        periods = ('PRELIM', 'MIDTERM', 'PREFINAL', 'FINAL')
        for schedule in page:
            subject_categories = [
                row for row in category_rows if row['subject_id'] == schedule.subject_id
            ]
            configured_periods = sum(
                any(row['grading_period'] == period for row in subject_categories)
                for period in periods
            )
            weights_ready = all(
                abs(sum(
                    (row['weight'] for row in subject_categories if row['grading_period'] == period),
                    Decimal('0'),
                ) - Decimal('100')) < Decimal('0.01')
                and any(row['grading_period'] == period for row in subject_categories)
                for period in periods
            )
            student_count = enrollment_counts.get(schedule.id, 0)
            expected_periods = student_count * len(periods)
            completed_periods = completed_period_counts.get(schedule.id, 0)
            results.append({
                'schedule': SubjectScheduleSerializer(schedule).data,
                'active_student_count': student_count,
                'grade_item_count': item_counts.get(schedule.id, 0),
                'pending_item_count': pending_counts.get(schedule.id, 0),
                'configured_period_count': configured_periods,
                'weights_ready': weights_ready,
                'completed_period_count': completed_periods,
                'expected_period_count': expected_periods,
                'completion_percent': round(
                    min(100, (completed_periods / expected_periods) * 100)
                ) if expected_periods else 0,
            })

        active_schedules = schedules.order_by()
        summary = {
            'active_classes': active_schedules.count(),
            'active_enrollments': ScheduleStudent.objects.filter(
                schedule__in=active_schedules, is_active=True,
            ).count(),
            'grade_items': GradeItem.objects.filter(schedule__in=active_schedules).count(),
            'pending_records': (
                StudentCategoryGrade.objects.filter(schedule__in=active_schedules, completion_status='PENDING').count()
                + PeriodGrade.objects.filter(schedule__in=active_schedules, completion_status='PENDING').count()
                + FinalGrade.objects.filter(schedule__in=active_schedules, completion_status='PENDING').count()
            ),
            'completed_finals': FinalGrade.objects.filter(schedule__in=active_schedules, completion_status='COMPLETE').count(),
        }
        terms = SchoolYearSemester.objects.select_related('school_year').order_by(
            '-school_year__start_year', 'semester', 'id',
        )
        return Response({
            'summary': summary,
            'terms': SchoolYearSemesterSerializer(terms, many=True).data,
            'count': count,
            'next': offset + limit if offset + limit < count else None,
            'previous': max(0, offset - limit) if offset > 0 else None,
            'results': results,
        })


class TeacherGradebookView(APIView):
    permission_classes = [IsAdminTeacher]

    def get(self, request):
        schedule_id = request.query_params.get('schedule')
        if not schedule_id or not schedule_id.isdigit():
            return Response({'detail': 'A valid schedule is required.'}, status=400)
        schedule = get_managed_schedule_or_404(
            request.user,
            schedule_id,
            SubjectSchedule.objects.select_related('subject', 'school_year_semester__school_year'),
        )
        requested_item = request.query_params.get('item', '').strip()
        requested_category = request.query_params.get('category', '').strip()
        requested_period = request.query_params.get('period', '').strip().upper()
        if not requested_period and requested_item.isdigit():
            requested_period = GradeItem.objects.filter(pk=requested_item, schedule=schedule).values_list(
                'grade_category__grading_period', flat=True,
            ).first()
        if not requested_period and requested_category.isdigit():
            requested_period = GradeCategory.objects.filter(pk=requested_category, subject=schedule.subject).values_list(
                'grading_period', flat=True,
            ).first()
        period = requested_period or 'PRELIM'
        if period not in GradePublication.Period.values or period == GradePublication.Period.OVERALL:
            raise serializers.ValidationError({'period': 'Select a valid grading period.'})
        categories = GradeCategory.objects.filter(subject=schedule.subject).select_related('subject', 'template_item')
        if period:
            categories = categories.filter(grading_period=period)
        categories = categories.order_by('category', 'name', 'id')
        selected_category = next(
            (category for category in categories if requested_category.isdigit() and category.id == int(requested_category)),
            categories.first(),
        )
        items = list(
            GradeItem.objects.filter(schedule=schedule, grade_category=selected_category)
            .select_related('grade_category__subject', 'module_activity', 'attendance_session')
            .annotate(saved_score_count=Count('student_scores'))
            .order_by('grade_category_id', 'order', 'id')
        ) if selected_category else []
        selected_item = next(
            (item for item in items if requested_item.isdigit() and item.id == int(requested_item)),
            items[0] if items else None,
        )
        limit = bounded_query_int(request.query_params.get('limit'), 50, 100)
        offset = bounded_query_int(request.query_params.get('offset'), 0)
        search = request.query_params.get('search', '').strip()
        roster_filter = request.query_params.get('filter', 'ALL').strip().upper()
        include_metadata = request.query_params.get('metadata') != '0'
        matrix = request.query_params.get('view') == 'matrix'
        enrollment_queryset = ScheduleStudent.objects.filter(schedule=schedule, is_active=True)
        total_count = enrollment_queryset.count()
        requested_student = request.query_params.get('student', '').strip()
        if requested_student.isdigit():
            enrollment_queryset = enrollment_queryset.filter(student_id=int(requested_student))
        if search:
            enrollment_queryset = enrollment_queryset.filter(
                Q(student__first_name__icontains=search) | Q(student__middle_name__icontains=search)
                | Q(student__last_name__icontains=search)
                | Q(student__username__icontains=search)
                | Q(student__student_profile__student_number__icontains=search)
            )
        status_counts = dict.fromkeys(('PENDING', 'ONLINE', 'REVIEW', 'PAPER', 'MANUAL', 'ATTENDANCE', 'EXCUSED', 'OVERRIDDEN'), 0)
        if matrix and selected_category:
            resolved_categories = StudentCategoryGrade.objects.filter(
                schedule=schedule, grade_category=selected_category, student_id=OuterRef('student_id'),
                completion_status__in=('COMPLETE', 'NOT_APPLICABLE'),
            )
            enrollment_queryset = enrollment_queryset.annotate(_roster_status=Case(
                When(Exists(resolved_categories), then=Value('COMPLETE')),
                default=Value('PENDING'), output_field=CharField(),
            ))
        elif selected_item:
            score_rows = StudentGradeItemScore.objects.filter(
                grade_item=selected_item,
                student_id=OuterRef('student_id'),
            )
            paper_attempts = ModuleActivityAttempt.objects.filter(
                paper_grade_item=selected_item,
                student_id=OuterRef('student_id'),
                submission_method=ModuleActivityAttempt.SubmissionMethod.PAPER,
                status=ModuleActivityAttempt.Status.SUBMITTED,
            )
            online_attempts = ModuleActivityAttempt.objects.none()
            if selected_item.module_activity_id:
                online_attempts = ModuleActivityAttempt.objects.filter(
                    activity_id=selected_item.module_activity_id,
                    student_id=OuterRef('student_id'),
                    submission_method=ModuleActivityAttempt.SubmissionMethod.ONLINE,
                    status=ModuleActivityAttempt.Status.SUBMITTED,
                    context_type='CLASS',
                    schedule=schedule,
                )
            enrollment_queryset = enrollment_queryset.annotate(
                _has_selected_score=Exists(score_rows),
                _selected_score_status=Subquery(score_rows.values('status')[:1]),
                _selected_score_origin=Subquery(score_rows.values('origin')[:1]),
                _has_paper_attempt=Exists(paper_attempts),
                _has_online_attempt=Exists(online_attempts),
            ).annotate(
                _roster_status=Case(
                    When(_selected_score_status=StudentGradeItemScore.Status.EXCUSED, then=Value('EXCUSED')),
                    When(_selected_score_origin=StudentGradeItemScore.Origin.OVERRIDE, then=Value('OVERRIDDEN')),
                    When(_has_paper_attempt=True, then=Value('PAPER')),
                    When(_has_online_attempt=True, _has_selected_score=False, then=Value('REVIEW')),
                    When(_has_online_attempt=True, then=Value('ONLINE')),
                    When(_has_selected_score=True, then=Value(
                        'ATTENDANCE' if selected_item.source_type == GradeItemSourceType.ATTENDANCE else 'MANUAL',
                    )),
                    default=Value('PENDING'),
                    output_field=CharField(),
                ),
            )
            if include_metadata:
                status_counts.update(grouped_counts(enrollment_queryset, '_roster_status'))
        else:
            enrollment_queryset = enrollment_queryset.annotate(
                _roster_status=Value('PENDING', output_field=CharField()),
            )
            status_counts['PENDING'] = enrollment_queryset.count()

        if matrix and roster_filter not in ('ALL', 'PENDING', 'COMPLETE'):
            roster_filter = 'ALL'
        if roster_filter != 'ALL':
            enrollment_queryset = enrollment_queryset.filter(_roster_status=roster_filter)
        count = enrollment_queryset.count()
        page_enrollments = list(
            enrollment_queryset.select_related('student__student_profile').order_by(
                'student__last_name', 'student__first_name', 'student__username', 'id',
            )[offset:offset + limit]
        )
        page_student_ids = [row.student_id for row in page_enrollments]
        displayed_items = items if matrix else [selected_item] if selected_item else []
        item_ids = [item.id for item in displayed_items]
        scores = StudentGradeItemScore.objects.filter(
            grade_item_id__in=item_ids,
            student_id__in=page_student_ids,
        ).select_related('grade_item__grade_category', 'student')
        category_grades = StudentCategoryGrade.objects.filter(
            schedule=schedule,
            grade_category=selected_category,
            student_id__in=page_student_ids,
        ).select_related('schedule', 'subject', 'student', 'grade_category')
        activity_ids = {item.module_activity_id for item in displayed_items if item.module_activity_id}
        attempts = ModuleActivityAttempt.objects.filter(
            activity_id__in=activity_ids,
            student_id__in=page_student_ids,
            status=ModuleActivityAttempt.Status.SUBMITTED,
        ).filter(
            Q(
                submission_method=ModuleActivityAttempt.SubmissionMethod.ONLINE,
                context_type='CLASS',
                schedule=schedule,
            )
            | Q(
                submission_method=ModuleActivityAttempt.SubmissionMethod.PAPER,
                paper_grade_item_id__in=item_ids,
            )
        ).select_related('student').defer('question_snapshot', 'draft_answers')
        activities = []
        setup = None
        if include_metadata:
            activities = ModuleActivity.objects.filter(id__in=activity_ids).select_related('module', 'lesson')
            required_category_ids = set(GradeItem.objects.filter(
                schedule=schedule, grade_category__in=categories, is_required=True,
            ).values_list('grade_category_id', flat=True))
            setup = {
                'category_weight': str(sum(category.weight for category in categories)),
                'categories_without_required_items': [
                    {'id': category.id, 'name': category.name}
                    for category in categories if category.id not in required_category_ids
                ],
            }
        recorded_by_ids = attempts.exclude(recorded_by_id=None).values_list('recorded_by_id', flat=True)
        users = User.objects.filter(id__in=recorded_by_ids)
        context = {'request': request}
        return Response({
            'schedule': SubjectScheduleSerializer(schedule, context=context).data,
            'period': period,
            'enrollments': ScheduleStudentSerializer(page_enrollments, many=True, context=context).data,
            'categories': GradeCategorySerializer(categories if include_metadata else [], many=True, context=context).data,
            'items': GradeItemSerializer(items if include_metadata else [], many=True, context=context).data,
            'scores': StudentGradeItemScoreSerializer(scores, many=True, context=context).data,
            'category_grades': StudentCategoryGradeSerializer(category_grades, many=True, context=context).data,
            'modules': [],
            'activities': ModuleActivitySerializer(activities, many=True, context=context).data,
            'activity_attempts': ModuleActivityAttemptSummarySerializer(attempts, many=True, context=context).data,
            'attendance_sessions': [],
            'users': UserSerializer(users, many=True, context=context).data,
            'status_counts': status_counts,
            'row_statuses': {row.student_id: row._roster_status for row in page_enrollments},
            'setup': setup,
            'count': count,
            'total_count': total_count,
            'next': offset + limit if offset + limit < count else None,
            'previous': max(0, offset - limit) if offset > 0 else None,
        })


class TeacherGradeSourceOptionsView(APIView):
    permission_classes = [IsAdminTeacher]

    def get(self, request):
        schedule = get_managed_schedule_or_404(
            request.user, request.query_params.get('schedule'),
            SubjectSchedule.objects.select_related('subject'),
        )
        source_type = request.query_params.get('type', 'MODULE_ACTIVITY').strip().upper()
        search = request.query_params.get('search', '').strip()
        limit = bounded_query_int(request.query_params.get('limit'), 20, 50)
        offset = bounded_query_int(request.query_params.get('offset'), 0)
        if source_type == 'MODULE_ACTIVITY':
            modules = Module.objects.filter(
                Q(subject=schedule.subject) | Q(subjects=schedule.subject),
            ).distinct()
            queryset = ModuleActivity.objects.filter(module__in=modules).order_by('title', 'id')
            if search:
                queryset = queryset.filter(title__icontains=search)
            count = queryset.count()
            rows = queryset[offset:offset + limit]
            results = [
                {'value': row.id, 'label': row.title, 'points': row.points_possible}
                for row in rows
            ]
        elif source_type == 'ATTENDANCE':
            queryset = AttendanceSession.objects.filter(schedule=schedule).order_by('-date', '-id')
            if search:
                queryset = queryset.filter(title__icontains=search)
            count = queryset.count()
            rows = queryset[offset:offset + limit]
            results = [
                {
                    'value': row.id,
                    'label': row.title or str(row.date),
                    'points': row.points_possible,
                }
                for row in rows
            ]
        else:
            return Response({'detail': 'Type must be MODULE_ACTIVITY or ATTENDANCE.'}, status=400)
        return Response({
            'count': count,
            'next': offset + limit if offset + limit < count else None,
            'previous': max(0, offset - limit) if offset > 0 else None,
            'results': results,
        })


def bounded_query_int(value, default, maximum=None):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    parsed = max(0, parsed)
    return min(parsed, maximum) if maximum is not None else parsed


def grouped_counts(queryset, field):
    return {
        row[field]: row['total']
        for row in queryset.values(field).annotate(total=Count('id'))
    }


class GradebookReleaseView(APIView):
    permission_classes = [IsAdminTeacher]

    def get(self, request, schedule_id):
        schedule = get_managed_schedule_or_404(request.user, schedule_id)
        releases = GradePublication.objects.filter(schedule=schedule).order_by('-published_at', '-id')
        return Response({
            'publishing_enabled': settings.GRADEBOOK_PUBLISHING_ENABLED,
            'pilot_enabled': GradeReleasePilot.objects.filter(schedule=schedule).exists(),
            'releases': list(releases.values(
                'id', 'period', 'revision', 'published_at', 'withdrawn_at', 'publication_note', 'withdrawal_reason',
            )[:100]),
        }, headers={'Cache-Control': 'no-store'})

    @transaction.atomic
    def post(self, request, schedule_id):
        if not settings.GRADEBOOK_PUBLISHING_ENABLED:
            raise PermissionDenied('Grade publishing is disabled.')
        schedule = get_managed_schedule_or_404(request.user, schedule_id, SubjectSchedule.objects.select_for_update())
        if not schedule.is_active:
            raise serializers.ValidationError({'schedule': 'Archived classes cannot start a publishing pilot.'})
        GradeReleasePilot.objects.get_or_create(schedule=schedule, defaults={'enabled_by': request.user})
        return Response({'pilot_enabled': True})


class GradebookHistoryView(APIView):
    permission_classes = [IsAdminTeacher]

    def get(self, request, schedule_id):
        schedule = get_managed_schedule_or_404(request.user, schedule_id)
        changes = GradeChange.objects.filter(schedule=schedule)
        for parameter in ('item', 'student'):
            value = request.query_params.get(parameter, '')
            if value.isdigit():
                changes = changes.filter(**{f'{parameter}_id': value})
        return Response(list(changes.values(
            'id', 'item_id', 'student_id', 'actor__username', 'action', 'before', 'after', 'created_at',
        )[:50]), headers={'Cache-Control': 'no-store'})


class GradePublicationViewSet(viewsets.ReadOnlyModelViewSet):
    """Immutable student-facing grade releases; live grade tables remain working drafts."""

    serializer_class = GradePublicationSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        queryset = GradePublication.objects.select_related(
            'schedule__subject', 'schedule__school_year_semester__school_year',
            'published_by', 'withdrawn_by',
        ).prefetch_related('student_snapshots')
        user = self.request.user
        if user.is_admin_teacher:
            return queryset.filter(schedule__in=managed_schedules_for(user))
        queryset = queryset.prefetch_related(None).prefetch_related(Prefetch(
            'student_snapshots', queryset=PublishedStudentGrade.objects.filter(student=user),
            to_attr='released_student_snapshots',
        ))
        if not settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            queryset = queryset.filter(schedule__grade_release_pilot__isnull=False)
        return queryset.filter(
            withdrawn_at__isnull=True,
            student_snapshots__student=user,
            schedule__students__student=user,
            schedule__students__is_active=True,
            schedule__is_active=True,
        ).distinct()

    @action(detail=False, methods=['post'])
    def preview(self, request):
        require_teacher(request)
        schedule, period = self.release_context(request)
        active = GradePublication.objects.filter(schedule=schedule, period=period, withdrawn_at__isnull=True).first()
        snapshots, revision = publication_preview(schedule, period, active)
        current = {snapshot['student_id']: snapshot_digest(snapshot) for snapshot in snapshots}
        previous = dict(active.student_snapshots.values_list('student_id', 'snapshot_sha256')) if active else None
        return Response({
            'student_count': len(snapshots), 'preview_revision': revision,
            'active_revision': active.revision if active else None,
            'has_unpublished_changes': previous != current,
            'sample': snapshots[0],
        }, headers={'Cache-Control': 'no-store'})

    def release_context(self, request, *, lock=False):
        schedule_id = request.data.get('schedule')
        period = str(request.data.get('period', '')).strip().upper()
        if period not in GradePublication.Period.values:
            raise serializers.ValidationError({'period': 'Select a valid grading period.'})
        if not str(schedule_id).isdigit():
            raise serializers.ValidationError({'schedule': 'Select a valid class.'})
        schedules = SubjectSchedule.objects.select_related('subject', 'school_year_semester__school_year')
        if lock:
            schedules = schedules.select_for_update(of=('self',))
        schedule = get_managed_schedule_or_404(request.user, schedule_id, schedules)
        pilot = GradeReleasePilot.objects.filter(schedule=schedule).exists()
        if (pilot and not settings.GRADEBOOK_PUBLISHING_ENABLED) or (
            not pilot and not settings.REAL_STUDENT_PRIVACY_ENFORCEMENT
        ):
            raise PermissionDenied('Grade publishing is unavailable for this class.')
        return schedule, period

    @action(detail=False, methods=['post'], url_path='publish')
    @transaction.atomic
    def publish(self, request):
        if not request.user.is_admin_teacher:
            raise PermissionDenied('Only the assigned teacher or an administrator may publish grades.')
        schedule, period = self.release_context(request, lock=True)
        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT and not AdultRosterAttestation.objects.filter(
            schedule=schedule, revoked_at__isnull=True,
        ).exists():
            raise serializers.ValidationError({
                'schedule': 'An administrator must attest that this class roster is verified as adult before grades can be published.',
            })

        active = GradePublication.objects.select_for_update().filter(
            schedule=schedule, period=period, withdrawn_at__isnull=True,
        ).first()
        note = str(request.data.get('publication_note', '')).strip()
        if len(note) > 450:
            raise serializers.ValidationError({'publication_note': 'Use at most 450 characters.'})
        if active and not note:
            raise serializers.ValidationError({
                'publication_note': 'A revision note is required when replacing a published grade.',
            })
        if GradeReleasePilot.objects.filter(schedule=schedule).exists():
            from .batch_scores import GradeScoreConflict

            list(GradeItem.objects.filter(schedule=schedule).select_for_update().order_by('pk').values_list('pk', flat=True))
            snapshots, revision_token = publication_preview(schedule, period, active)
            if request.data.get('preview_revision') != revision_token:
                raise GradeScoreConflict('The preview is missing or out of date. Preview the current grades again.')
        else:
            snapshots = build_publication_snapshots(schedule, period)
        revision = (
            GradePublication.objects.filter(schedule=schedule, period=period)
            .aggregate(maximum=Max('revision'))['maximum'] or 0
        ) + 1
        now = timezone.now()
        if active:
            active.withdrawn_by = request.user
            active.withdrawn_at = now
            active.withdrawal_reason = f'Superseded by revision {revision}: {note}'
            active.save(update_fields=('withdrawn_by', 'withdrawn_at', 'withdrawal_reason'))
        publication = GradePublication.objects.create(
            schedule=schedule,
            period=period,
            revision=revision,
            publication_note=note,
            published_by=request.user,
        )
        PublishedStudentGrade.objects.bulk_create([
            PublishedStudentGrade(
                publication=publication,
                student_id=snapshot['student_id'],
                snapshot=snapshot,
                snapshot_sha256=snapshot_digest(snapshot),
            )
            for snapshot in snapshots
        ])
        publication = self.get_queryset().get(pk=publication.pk)
        return Response(
            self.get_serializer(publication).data,
            status=status.HTTP_201_CREATED,
        )

    @action(detail=True, methods=['post'], url_path='withdraw')
    @transaction.atomic
    def withdraw(self, request, pk=None):
        if not request.user.is_admin_teacher:
            raise PermissionDenied('Only the assigned teacher or an administrator may withdraw grades.')
        reason = str(request.data.get('reason', '')).strip()
        if not reason or len(reason) > 500:
            raise serializers.ValidationError({'reason': 'A withdrawal reason is required.'})
        target = self.get_object()
        SubjectSchedule.objects.select_for_update().get(pk=target.schedule_id)
        if not settings.GRADEBOOK_PUBLISHING_ENABLED and GradeReleasePilot.objects.filter(schedule_id=target.schedule_id).exists():
            raise PermissionDenied('Grade publishing controls are disabled.')
        publication = GradePublication.objects.select_for_update().get(pk=target.pk)
        if publication.withdrawn_at:
            raise serializers.ValidationError({'detail': 'This publication is already withdrawn.'})
        publication.withdrawn_by = request.user
        publication.withdrawn_at = timezone.now()
        publication.withdrawal_reason = reason
        publication.save(update_fields=('withdrawn_by', 'withdrawn_at', 'withdrawal_reason'))
        return Response(self.get_serializer(publication).data)


class SubjectGradingPolicyViewSet(viewsets.ModelViewSet):
    queryset = SubjectGradingPolicy.objects.select_related('subject', 'source_template')
    serializer_class = SubjectGradingPolicySerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    search_fields = ('subject__code', 'subject__name', 'source_template__name')

    @transaction.atomic
    def perform_update(self, serializer):
        original = grading_policy_values(serializer.instance)
        policy = serializer.save()
        record_policy_change(self.request.user, policy.subject, original, grading_policy_values(policy))


class GradingTemplateViewSet(CachedReferenceListMixin, viewsets.ModelViewSet):
    cache_namespace = 'grading-templates'
    queryset = GradingTemplate.objects.prefetch_related('items')
    serializer_class = GradingTemplateSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    search_fields = ('name', 'description')

    def template_impact(self, template, subject):
        proposed, retained = template.subject_category_plan(subject)
        weights = {
            period: sum(item.weight for item in proposed + retained if item.grading_period == period)
            for period in ('PRELIM', 'MIDTERM', 'PREFINAL', 'FINAL')
        }
        return {
            'created': [item.name for item in proposed if item.pk is None],
            'updated': [item.name for item in proposed if item.pk is not None],
            'retained': [item.name for item in retained],
            'weights': {period: str(weight) for period, weight in weights.items()},
            'valid': bool(proposed) and all(weight == Decimal('100') for weight in weights.values()),
            'class_count': subject.schedules.filter(is_active=True).count(),
        }

    @action(detail=True, methods=['get'], url_path='apply-preview', permission_classes=[IsAdminTeacher])
    def apply_preview(self, request, pk=None):
        subject = get_object_or_404(Subject, pk=request.query_params.get('subject'))
        return Response(self.template_impact(self.get_object(), subject))

    @action(detail=True, methods=['post'], url_path='apply-to-subject')
    @transaction.atomic
    def apply_to_subject(self, request, pk=None):
        template = self.get_object()
        subject_id = request.data.get('subject')
        subject = get_object_or_404(Subject.objects.select_for_update(), pk=subject_id)
        impact = self.template_impact(template, subject)
        if not impact['valid']:
            raise serializers.ValidationError({'template': 'Every period must total 100% after applying the template.'})
        before = grading_policy_values(getattr(subject, 'grading_policy', None))
        categories = template.apply_to_subject(subject)
        policy = SubjectGradingPolicy.objects.get(subject=subject)
        record_policy_change(request.user, subject, before, {
            **grading_policy_values(policy), 'template_id': template.pk, 'category_weights': impact['weights'],
        })
        enrollment_count = ScheduleStudent.objects.filter(
            schedule__subject=subject,
            schedule__is_active=True,
            is_active=True,
        ).count()
        if enrollment_count > 250:
            from jobs.models import BackgroundJob

            job = BackgroundJob.objects.filter(
                job_type=BackgroundJob.Type.GRADE_RECALCULATION,
                idempotency_key=f'grade-recalculation:subject:{subject.id}',
            ).order_by('-created_at').first()
            if job and job.owner_id is None:
                job.owner = request.user
                job.save(update_fields=('owner',))
            return Response({
                'synced_categories': len(categories),
                'job': str(job.id) if job else None,
                'status': job.status if job else BackgroundJob.Status.PENDING,
            }, status=status.HTTP_202_ACCEPTED)
        return Response({'synced_categories': len(categories)})


class GradingTemplateItemViewSet(viewsets.ModelViewSet):
    queryset = GradingTemplateItem.objects.select_related('template')
    serializer_class = GradingTemplateItemSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    search_fields = ('name', 'category', 'grading_period', 'template__name')


class GradeCategoryViewSet(viewsets.ModelViewSet):
    queryset = GradeCategory.objects.select_related('subject', 'template_item')
    serializer_class = GradeCategorySerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    search_fields = ('name', 'category', 'grading_period', 'subject__code', 'subject__name')

    @transaction.atomic
    def perform_update(self, serializer):
        category = serializer.instance
        changes_target = any(
            field in serializer.validated_data and serializer.validated_data[field] != getattr(category, field)
            for field in ('subject', 'grading_period', 'category')
        )
        if changes_target and (category.items.exists() or category.student_grades.exists()):
            raise serializers.ValidationError({'category': 'Move this category’s items and grade history before changing its grading context.'})
        before = {'category_id': category.pk, 'name': category.name, 'weight': str(category.weight)}
        category = serializer.save()
        record_policy_change(self.request.user, category.subject, before, {
            'category_id': category.pk, 'name': category.name, 'weight': str(category.weight),
        })

    def perform_destroy(self, category):
        if category.items.exists() or category.student_grades.exists():
            raise serializers.ValidationError({'category': 'Move the items and grade history before removing this category.'})
        subject = category.subject
        category.delete()
        from .signals import recompute_subject_students

        recompute_subject_students(subject)


class StudentCategoryGradeViewSet(viewsets.ModelViewSet):
    serializer_class = StudentCategoryGradeSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    def get_queryset(self):
        queryset = StudentCategoryGrade.objects.select_related('schedule', 'subject', 'student', 'grade_category')

        if self.request.user.is_admin_teacher:
            if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
                return queryset.filter(schedule__in=managed_schedules_for(self.request.user))
            return queryset

        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.none()

        return queryset.filter(student=self.request.user, schedule__grade_release_pilot__isnull=True).filter(
            Q(schedule__isnull=True)
            | Q(
                schedule__students__student=self.request.user,
                schedule__students__is_active=True,
                schedule__is_active=True,
            ),
        ).distinct()


class GradeItemViewSet(viewsets.ModelViewSet):
    serializer_class = GradeItemSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    @transaction.atomic
    def create(self, request, *args, **kwargs):
        self.lock_item_schedules(request.data.get('schedule'))
        return super().create(request, *args, **kwargs)

    @transaction.atomic
    def update(self, request, *args, **kwargs):
        item = self.get_object()
        self.lock_item_schedules(item.schedule_id, request.data.get('schedule'))
        return super().update(request, *args, **kwargs)

    def lock_item_schedules(self, *values):
        ids = {int(value) for value in values if str(value).isdigit()}
        if ids:
            allowed = managed_schedules_for(self.request.user).filter(pk__in=ids).order_by().values('pk')
            list(SubjectSchedule.objects.filter(pk__in=allowed)
                 .select_for_update().order_by('pk').values_list('pk', flat=True))

    @transaction.atomic
    def perform_destroy(self, item):
        if item.schedule_id:
            schedule = get_managed_schedule_or_404(self.request.user, item.schedule_id, SubjectSchedule.objects.select_for_update())
            if not schedule.is_active:
                raise serializers.ValidationError({'schedule': 'Archived classes cannot be edited.'})
            record_item_deletion(self.request.user, item)
        item.delete()

    def get_queryset(self):
        queryset = GradeItem.objects.select_related(
            'grade_category',
            'grade_category__subject',
            'schedule',
            'module_activity',
            'attendance_session',
        )

        if not self.request.user.is_admin_teacher and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.none()
        if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            queryset = queryset.filter(schedule__in=managed_schedules_for(self.request.user))
        elif not self.request.user.is_admin_teacher:
            queryset = queryset.filter(
                schedule__grade_release_pilot__isnull=True,
                schedule__students__student=self.request.user,
                schedule__students__is_active=True,
                schedule__is_active=True,
            ).distinct()

        schedule = self.request.query_params.get('schedule')
        source_type = self.request.query_params.get('source_type')
        grading_period = self.request.query_params.get('period')
        item_date = self.request.query_params.get('date')
        if schedule:
            queryset = queryset.filter(schedule_id=schedule)
        if source_type:
            queryset = queryset.filter(source_type=source_type)
        if grading_period:
            queryset = queryset.filter(grade_category__grading_period=grading_period)
        if item_date:
            queryset = queryset.filter(date=item_date)
        return queryset

    @action(detail=False, methods=['post'], url_path='assign-main-activity')
    @transaction.atomic
    def assign_main_activity(self, request):
        require_teacher(request)
        activity_id = request.data.get('module_activity')
        assignments = request.data.get('assignments')
        if not activity_id:
            raise serializers.ValidationError({'module_activity': 'A Quiz is required.'})
        if not isinstance(assignments, list) or not assignments:
            raise serializers.ValidationError({'assignments': 'Select at least one class assignment.'})

        activity = get_object_or_404(
            ModuleActivity.objects.select_related('module', 'lesson').prefetch_related('questions'),
            pk=activity_id,
        )
        readiness_errors = main_activity_readiness_errors(activity)
        if readiness_errors:
            raise serializers.ValidationError({'module_activity': readiness_errors})

        validated_rows = validate_main_activity_assignments(activity, assignments)
        items = []
        created_count = 0
        updated_count = 0
        for schedule, category, existing_item in validated_rows:
            values = {
                'schedule': schedule.id,
                'grade_category': category.id,
                'title': activity.title,
                'points_possible': activity.points_possible,
                'is_required': True,
                'source_type': GradeItemSourceType.MODULE_ACTIVITY,
                'module_activity': activity.id,
            }
            if existing_item and not any((
                existing_item.schedule_id != schedule.id,
                existing_item.grade_category_id != category.id,
                existing_item.title != activity.title,
                existing_item.points_possible != activity.points_possible,
                not existing_item.is_required,
                existing_item.source_type != GradeItemSourceType.MODULE_ACTIVITY,
                existing_item.module_activity_id != activity.id,
            )):
                items.append(existing_item)
                continue

            if existing_item:
                item_serializer = self.get_serializer(existing_item, data=values, partial=True)
            else:
                maximum = GradeItem.objects.filter(
                    schedule=schedule,
                    grade_category=category,
                ).aggregate(maximum=Max('order'))['maximum']
                values['order'] = (maximum if maximum is not None else -1) + 1
                item_serializer = self.get_serializer(data=values)
            item_serializer.is_valid(raise_exception=True)
            items.append(item_serializer.save())
            if existing_item:
                updated_count += 1
            else:
                created_count += 1

        return Response({
            'items': self.get_serializer(items, many=True).data,
            'created_count': created_count,
            'updated_count': updated_count,
        })

    @action(detail=False, methods=['post'], url_path='score-sheet')
    @transaction.atomic
    def score_sheet(self, request):
        item = self._create_score_sheet_item(request)
        save_score_sheet_roster(item, request.data.get('records'))
        return Response(score_sheet_payload(item), status=status.HTTP_201_CREATED)

    @action(detail=False, methods=['post'], url_path='score-sheet/start')
    @transaction.atomic
    def start_score_sheet(self, request):
        item = self._create_score_sheet_item(request, require_active_roster=True)
        return Response(score_sheet_payload(item), status=status.HTTP_201_CREATED)

    @action(
        detail=True,
        methods=['patch', 'delete'],
        url_path='score-sheet',
        url_name='manage-score-sheet',
    )
    @transaction.atomic
    def manage_score_sheet(self, request, pk=None):
        require_teacher(request)
        item = self.get_object()
        self.lock_item_schedules(item.schedule_id)
        item = get_object_or_404(self.get_queryset().select_for_update(of=('self',)), pk=pk, schedule_id=item.schedule_id)
        if not item.schedule_id or not item.schedule.is_active:
            raise serializers.ValidationError({
                'schedule': 'Archived or unassigned classes cannot manage score sheets.',
            })
        if item.source_type != GradeItemSourceType.MANUAL:
            raise serializers.ValidationError({
                'source_type': 'Only manual score sheets can be managed here.',
            })

        if request.method == 'DELETE':
            record_item_deletion(request.user, item)
            item.delete()
            return Response(status=status.HTTP_204_NO_CONTENT)

        editable_fields = {'title', 'date', 'points_possible', 'grade_category'}
        unsupported_fields = set(request.data) - editable_fields
        if unsupported_fields:
            raise serializers.ValidationError({
                'detail': 'Only title, date, maximum score, and category can be changed.',
            })

        values = {
            field: request.data[field]
            for field in editable_fields
            if field in request.data
        }
        if 'title' in values:
            raw_title = values['title']
            values['title'] = raw_title.strip() if isinstance(raw_title, str) else raw_title
            if not values['title'] or not isinstance(values['title'], str):
                raise serializers.ValidationError({'title': 'An activity title is required.'})
        if 'date' in values and not values['date']:
            raise serializers.ValidationError({'date': 'A score-sheet date is required.'})

        item_serializer = self.get_serializer(item, data=values, partial=True)
        item_serializer.is_valid(raise_exception=True)
        category = item_serializer.validated_data.get('grade_category', item.grade_category)
        if category.category == GradeCategoryChoices.ATTENDANCE:
            raise serializers.ValidationError({
                'grade_category': 'Use the attendance workflow for attendance categories.',
            })
        if category.subject_id != item.schedule.subject_id:
            raise serializers.ValidationError({
                'grade_category': 'This category does not belong to the score-sheet class.',
            })

        item = item_serializer.save()
        return Response(score_sheet_payload(item))

    def _create_score_sheet_item(self, request, require_active_roster=False):
        require_teacher(request)
        schedule = get_object_or_404(
            SubjectSchedule.objects.select_for_update(of=('self',)).select_related('subject'),
            pk=request.data.get('schedule'),
        )
        if not schedule.is_active:
            raise serializers.ValidationError({'schedule': 'Archived classes cannot record scores.'})

        category = get_object_or_404(GradeCategory, pk=request.data.get('grade_category'))
        if category.category == 'ATTENDANCE':
            raise serializers.ValidationError({
                'grade_category': 'Use the attendance workflow for attendance categories.',
            })
        if not request.data.get('date'):
            raise serializers.ValidationError({'date': 'A score-sheet date is required.'})
        if require_active_roster and not ScheduleStudent.objects.filter(
            schedule=schedule,
            is_active=True,
        ).exists():
            raise serializers.ValidationError({
                'records': 'Add at least one active student before recording scores.',
            })
        order = GradeItem.objects.filter(
            schedule=schedule,
            grade_category=category,
        ).aggregate(maximum=Max('order'))['maximum']
        item_serializer = self.get_serializer(data={
            'schedule': schedule.id,
            'grade_category': category.id,
            'title': request.data.get('title'),
            'date': request.data.get('date'),
            'points_possible': request.data.get('points_possible'),
            'order': (order if order is not None else -1) + 1,
            'is_required': True,
            'source_type': 'MANUAL',
        })
        item_serializer.is_valid(raise_exception=True)
        return item_serializer.save()

    @action(detail=True, methods=['get', 'put'], url_path='roster')
    @transaction.atomic
    def roster(self, request, pk=None):
        require_teacher(request)
        item = self.get_object()
        if request.method == 'PUT':
            if not item.schedule_id or not item.schedule.is_active:
                raise serializers.ValidationError({'schedule': 'Archived or unassigned classes cannot record scores.'})
            if item.source_type != 'MANUAL':
                raise serializers.ValidationError({'source_type': 'Only manual score sheets can be edited here.'})
            SubjectSchedule.objects.select_for_update(of=('self',)).get(pk=item.schedule_id)
            save_score_sheet_roster(item, request.data.get('records'))
            item.refresh_from_db()
        return Response(score_sheet_payload(item))

    @action(detail=True, methods=['put', 'delete'], url_path='mark')
    @transaction.atomic
    def mark(self, request, pk=None):
        require_teacher(request)
        item = self.get_object()
        if not item.schedule_id or not item.schedule.is_active:
            raise serializers.ValidationError({
                'schedule': 'Archived or unassigned classes cannot record scores.',
            })
        if item.source_type != GradeItemSourceType.MANUAL:
            raise serializers.ValidationError({
                'source_type': 'Only manual score sheets can be edited here.',
            })

        SubjectSchedule.objects.select_for_update(of=('self',)).get(pk=item.schedule_id)
        try:
            student_id = int(request.data.get('student'))
        except (TypeError, ValueError):
            raise serializers.ValidationError({'student': 'A valid student is required.'})

        enrollment = ScheduleStudent.objects.select_related(
            'student', 'student__student_profile',
        ).filter(
            schedule=item.schedule,
            student_id=student_id,
            is_active=True,
        ).first()
        if not enrollment:
            raise serializers.ValidationError({
                'student': 'The student is not part of the active class roster.',
            })

        existing = StudentGradeItemScore.objects.select_for_update().filter(
            grade_item=item,
            student_id=student_id,
        ).first()
        if request.method == 'DELETE':
            if existing:
                if existing.origin == StudentGradeItemScore.Origin.AUTOMATIC:
                    raise serializers.ValidationError({
                        'score': 'Automatically synchronized scores cannot be removed here.',
                    })
                before = score_values(existing)
                existing.delete()
                score_change(request.user, item, student_id, 'CLEAR', before, {}).save()
            return Response(status=status.HTTP_204_NO_CONTENT)

        validated = validate_score_sheet_mark(item, request.data)
        defaults = {
            'raw_score': validated['raw_score'],
            'status': validated['status'],
            'origin': StudentGradeItemScore.Origin.MANUAL,
            'override_reason': (
                validated['remarks']
                if validated['status'] == StudentGradeItemScore.Status.EXCUSED
                else ''
            ),
            'remarks': validated['remarks'],
        }
        before = score_values(existing)
        if existing:
            for field, value in defaults.items():
                setattr(existing, field, value)
            existing.save()
            score = existing
        else:
            score = StudentGradeItemScore.objects.create(
                grade_item=item,
                student_id=student_id,
                **defaults,
            )
        after = score_values(score)
        if before != after:
            score_change(request.user, item, student_id, 'MARK', before, after).save()
        return Response(StudentGradeItemScoreSerializer(score).data)

    @action(detail=True, methods=['post'])
    @transaction.atomic
    def resync(self, request, pk=None):
        from .source_sync import sync_grade_item

        item = self.get_object()
        schedule = get_managed_schedule_or_404(request.user, item.schedule_id, SubjectSchedule.objects.select_for_update())
        if not schedule.is_active:
            raise serializers.ValidationError({'schedule': 'Archived classes cannot be edited.'})
        return Response({'synchronized_scores': sync_grade_item(item)})

    @action(detail=True, methods=['get'], url_path='next-paper-student')
    def next_paper_student(self, request, pk=None):
        require_teacher(request)
        item = self.get_object()
        if not item.schedule_id or not item.schedule.is_active or not item.module_activity_id:
            return Response({'student': None})
        candidates = ScheduleStudent.objects.filter(schedule=item.schedule, is_active=True)
        current_id = request.query_params.get('after', '')
        current = candidates.filter(student_id=current_id).select_related('student').first() if current_id.isdigit() else None
        submitted = ModuleActivityAttempt.objects.filter(
            activity_id=item.module_activity_id, student_id=OuterRef('student_id'), status='SUBMITTED',
        ).filter(Q(paper_grade_item=item, submission_method='PAPER') | Q(
            schedule=item.schedule, context_type='CLASS', submission_method='ONLINE',
        ))
        scored = StudentGradeItemScore.objects.filter(grade_item=item, student_id=OuterRef('student_id'))
        candidates = candidates.filter(~Exists(submitted), ~Exists(scored)).select_related('student')
        fields = ('student__last_name', 'student__first_name', 'student__username')
        candidates = candidates.order_by(*fields, 'pk')
        if current:
            later = (
                Q(student__last_name__gt=current.student.last_name)
                | Q(student__last_name=current.student.last_name, student__first_name__gt=current.student.first_name)
                | Q(student__last_name=current.student.last_name, student__first_name=current.student.first_name,
                    student__username__gt=current.student.username)
            )
            enrollment = candidates.filter(later).first() or candidates.first()
        else:
            enrollment = candidates.first()
        if not enrollment:
            return Response({'student': None})
        student = enrollment.student
        return Response({'student': student.pk, 'name': student.get_full_name() or student.username})


def record_item_deletion(actor, item):
    GradeChange.objects.create(
        schedule_id=item.schedule_id, actor=actor, item_id=item.id, action='DELETE_ITEM',
        before={'title': item.title, 'points_possible': str(item.points_possible), 'score_count': item.student_scores.count()},
    )


def grading_policy_values(policy):
    if policy is None:
        return {}
    return {field: str(getattr(policy, field)) for field in (
        'transmutation_base', 'transmutation_scale',
        'prelim_weight', 'midterm_weight', 'prefinal_weight', 'final_weight',
    )}


def record_policy_change(actor, subject, before, after):
    if before != after:
        GradeChange.objects.bulk_create([
            GradeChange(schedule_id=schedule, actor=actor, action='GRADING_POLICY', before=before, after=after)
            for schedule in subject.schedules.values_list('id', flat=True)
        ], batch_size=500)


def require_teacher(request):
    if not request.user.is_admin_teacher:
        raise PermissionDenied('Only the teacher can manage class score sheets.')


def main_activity_readiness_errors(activity):
    errors = []
    if activity.activity_type != ModuleActivity.ActivityType.INTERACTIVE or not activity.lesson_id:
        errors.append('Only an interactive lesson Quiz can be assigned.')
    if not activity.is_published:
        errors.append('Publish the Quiz before assigning it.')
    if not activity.title.strip():
        errors.append('Add a title before assigning it.')
    if not activity.instructions.strip():
        errors.append('Add instructions before assigning it.')
    if not activity.grading_period:
        errors.append('Select the Quiz grading period before assigning it.')
    if activity.points_possible <= 0:
        errors.append('Points possible must be greater than zero.')
    if not any(question.is_published for question in activity.questions.all()):
        errors.append('Publish at least one question before assigning it.')
    return errors


def validate_main_activity_assignments(activity, assignments):
    row_errors = {}
    parsed_rows = []
    schedule_ids = []
    category_ids = []
    for index, assignment in enumerate(assignments):
        if not isinstance(assignment, dict):
            row_errors[index] = {'detail': 'Each assignment must be an object.'}
            continue
        try:
            schedule_id = int(assignment.get('schedule'))
            category_id = int(assignment.get('grade_category'))
        except (TypeError, ValueError):
            row_errors[index] = {'detail': 'A valid class and Quiz category are required.'}
            continue
        if schedule_id in schedule_ids:
            row_errors[index] = {'schedule': 'Each class may appear only once.'}
            continue
        schedule_ids.append(schedule_id)
        category_ids.append(category_id)
        parsed_rows.append((index, schedule_id, category_id))

    schedules = {
        schedule.id: schedule
        for schedule in SubjectSchedule.objects.select_for_update(of=('self',)).select_related(
            'subject', 'school_year_semester',
        ).filter(pk__in=schedule_ids)
    }
    categories = {
        category.id: category
        for category in GradeCategory.objects.select_related('subject').filter(pk__in=category_ids)
    }
    validated = []
    for index, schedule_id, category_id in parsed_rows:
        schedule = schedules.get(schedule_id)
        category = categories.get(category_id)
        errors = {}
        if not schedule:
            errors['schedule'] = 'This class does not exist.'
        elif not schedule.is_active or not schedule.school_year_semester.is_active:
            errors['schedule'] = 'Inactive classes or terms cannot be assigned.'
        if not category:
            errors['grade_category'] = 'This grade category does not exist.'
        elif category.category != GradeCategoryChoices.QUIZ:
            errors['grade_category'] = 'Select an existing Quiz category.'
        elif category.grading_period != activity.grading_period:
            errors['grade_category'] = 'The Quiz category must match the Quiz grading period.'
        if schedule and category and schedule.subject_id != category.subject_id:
            errors['grade_category'] = 'This Quiz category does not belong to the selected class subject.'
        if schedule and not (
            activity.module.subject_id == schedule.subject_id
            or activity.module.subjects.filter(pk=schedule.subject_id).exists()
        ):
            errors['schedule'] = 'This class subject is not associated with the Quiz module.'

        linked_items = []
        if schedule:
            linked_items = list(
                GradeItem.objects.select_for_update(of=('self',)).filter(
                    schedule=schedule,
                    module_activity=activity,
                )
            )
            if len(linked_items) > 1:
                errors['schedule'] = 'This class has duplicate links that must be resolved first.'
        if errors:
            row_errors[index] = errors
        else:
            validated.append((schedule, category, linked_items[0] if linked_items else None))

    if row_errors:
        raise serializers.ValidationError({'assignments': row_errors})
    return validated


def active_score_roster(item):
    if not item.schedule_id:
        return []
    return list(
        ScheduleStudent.objects.select_for_update(of=('self',))
        .select_related('student', 'student__student_profile')
        .filter(schedule=item.schedule, is_active=True)
        .order_by(Lower('student__last_name'), Lower('student__first_name'), 'student_id')
    )


def validate_score_sheet_records(item, records, enrollments):
    if not isinstance(records, list):
        raise serializers.ValidationError({'records': 'Provide the complete active class roster.'})

    active_ids = {enrollment.student_id for enrollment in enrollments}
    submitted_ids = []
    validated = []
    score_field = serializers.DecimalField(
        max_digits=7,
        decimal_places=2,
        min_value=Decimal('0'),
        max_value=item.points_possible,
    )
    row_errors = {}
    for index, record in enumerate(records):
        if not isinstance(record, dict):
            row_errors[index] = {'detail': 'Each roster row must be an object.'}
            continue
        try:
            student_id = int(record.get('student'))
        except (TypeError, ValueError):
            row_errors[index] = {'student': 'A valid student is required.'}
            continue
        submitted_ids.append(student_id)
        row_status = str(record.get('status') or 'GRADED').upper()
        remarks = str(record.get('remarks') or '').strip()
        if row_status not in {'GRADED', 'EXCUSED'}:
            row_errors[index] = {'status': 'Status must be graded or excused.'}
            continue
        if row_status == 'EXCUSED':
            if not remarks:
                row_errors[index] = {'remarks': 'An excuse reason is required.'}
                continue
            raw_score = None
        else:
            value = record.get('raw_score')
            try:
                raw_score = score_field.run_validation('0' if value in (None, '') else value)
            except serializers.ValidationError as error:
                row_errors[index] = {'raw_score': error.detail}
                continue
        validated.append({
            'student_id': student_id,
            'raw_score': raw_score,
            'status': row_status,
            'remarks': remarks,
        })

    if len(submitted_ids) != len(set(submitted_ids)):
        raise serializers.ValidationError({'records': 'Each student can appear only once.'})
    if set(submitted_ids) != active_ids:
        raise serializers.ValidationError({
            'records': 'The active class roster changed. Reload the score sheet and try again.',
        })
    if row_errors:
        raise serializers.ValidationError({'records': row_errors})
    return validated


def validate_score_sheet_mark(item, record):
    row_status = str(record.get('status') or StudentGradeItemScore.Status.GRADED).upper()
    remarks = str(record.get('remarks') or '').strip()
    if len(remarks) > 160:
        raise serializers.ValidationError({'remarks': 'Use at most 160 characters.'})
    if row_status not in StudentGradeItemScore.Status.values:
        raise serializers.ValidationError({'status': 'Status must be graded or excused.'})
    if row_status == StudentGradeItemScore.Status.EXCUSED:
        if not remarks:
            raise serializers.ValidationError({'remarks': 'An excuse reason is required.'})
        raw_score = None
    else:
        value = record.get('raw_score')
        if value in (None, ''):
            raise serializers.ValidationError({'raw_score': 'Enter a score or explicitly skip as zero.'})
        try:
            raw_score = validate_grade_score(value, item.points_possible)
        except serializers.ValidationError as error:
            raise serializers.ValidationError({'raw_score': error.detail}) from error
    return {'raw_score': raw_score, 'remarks': remarks, 'status': row_status}


def save_score_sheet_roster(item, records):
    enrollments = active_score_roster(item)
    if not enrollments:
        raise serializers.ValidationError({'records': 'Add at least one active student before recording scores.'})
    validated = validate_score_sheet_records(item, records, enrollments)
    for record in validated:
        StudentGradeItemScore.objects.update_or_create(
            grade_item=item,
            student_id=record['student_id'],
            defaults={
                'raw_score': record['raw_score'],
                'status': record['status'],
                'origin': StudentGradeItemScore.Origin.MANUAL,
                'override_reason': record['remarks'] if record['status'] == 'EXCUSED' else '',
                'remarks': record['remarks'],
            },
        )


def score_sheet_payload(item):
    active_enrollments = list(
        item.schedule.students.select_related('student', 'student__student_profile')
        .filter(is_active=True)
        .order_by(Lower('student__last_name'), Lower('student__first_name'), 'student_id')
    ) if item.schedule_id else []
    scores = list(
        item.student_scores.select_related('student', 'student__student_profile')
        .order_by(Lower('student__last_name'), Lower('student__first_name'), 'student_id')
    )
    scores_by_student = {score.student_id: score for score in scores}
    active_ids = {enrollment.student_id for enrollment in active_enrollments}
    activity_attempts = {}
    is_activity_item = (
        item.source_type == GradeItemSourceType.MODULE_ACTIVITY
        and item.module_activity_id is not None
    )
    if is_activity_item:
        attempts = ModuleActivityAttempt.objects.filter(
            activity_id=item.module_activity_id,
            status=ModuleActivityAttempt.Status.SUBMITTED,
        ).filter(
            Q(
                submission_method=ModuleActivityAttempt.SubmissionMethod.ONLINE,
                context_type='CLASS',
                schedule_id=item.schedule_id,
            )
            | Q(
                submission_method=ModuleActivityAttempt.SubmissionMethod.PAPER,
                paper_grade_item_id=item.id,
            )
        ).values_list('student_id', 'id', 'submission_method', 'score')
        for student_id, attempt_id, submission_method, score in attempts:
            current = activity_attempts.setdefault(student_id, {
                'submission_status': 'PENDING',
                'paper_attempt_id': None,
                'paper_score': None,
            })
            if submission_method == ModuleActivityAttempt.SubmissionMethod.PAPER:
                current.update({
                    'submission_status': 'PAPER',
                    'paper_attempt_id': attempt_id,
                    'paper_score': format(score, 'f') if score is not None else None,
                })
            elif current['submission_status'] != 'PAPER':
                current['submission_status'] = 'ONLINE'

    rows = [
        score_sheet_row(
            enrollment.student,
            True,
            scores_by_student.get(enrollment.student_id),
            activity_attempts.get(enrollment.student_id) if is_activity_item else None,
            is_activity_item=is_activity_item,
        )
        for enrollment in active_enrollments
    ]
    rows.extend(
        score_sheet_row(
            score.student,
            False,
            score,
            activity_attempts.get(score.student_id) if is_activity_item else None,
            is_activity_item=is_activity_item,
        )
        for score in scores
        if score.student_id not in active_ids
    )
    graded = [score for score in scores if score.status == StudentGradeItemScore.Status.GRADED]
    return {
        'item': GradeItemSerializer(item).data,
        'rows': rows,
        'counts': {
            'student_count': len(rows),
            'active_count': len(active_enrollments),
            'graded_count': len(graded),
            'zero_count': sum(score.raw_score == 0 for score in graded),
            'excused_count': sum(
                score.status == StudentGradeItemScore.Status.EXCUSED for score in scores
            ),
        },
    }


def score_sheet_row(student, is_active, score, activity_attempt=None, *, is_activity_item=False):
    profile = getattr(student, 'student_profile', None)
    return {
        'student': student.id,
        'student_full_name': student.get_full_name() or student.username,
        'student_name': student.get_display_name() or student.username,
        'student_number': profile.student_number if profile else '',
        'is_active': is_active,
        'score_id': score.id if score else None,
        'raw_score': format(score.raw_score, 'f') if score and score.raw_score is not None else None,
        'status': score.status if score else 'GRADED',
        'remarks': score.remarks if score else '',
        'submission_status': (
            activity_attempt['submission_status'] if activity_attempt else 'PENDING'
        ) if is_activity_item else None,
        'paper_attempt_id': activity_attempt['paper_attempt_id'] if activity_attempt else None,
        'paper_score': activity_attempt['paper_score'] if activity_attempt else None,
    }


class StudentGradeItemScoreViewSet(viewsets.ModelViewSet):
    serializer_class = StudentGradeItemScoreSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    @transaction.atomic
    def perform_create(self, serializer):
        item = serializer.validated_data['grade_item']
        student = serializer.validated_data['student']
        item, student = self.editable_item(item.pk, student.pk)
        if item.source_type != GradeItemSourceType.MANUAL:
            raise serializers.ValidationError({'grade_item': 'Use the source workflow to record this score.'})
        if StudentGradeItemScore.objects.filter(grade_item=item, student=student).exists():
            raise serializers.ValidationError({'student': 'This student already has a score for the item.'})
        if serializer.validated_data.get('status', StudentGradeItemScore.Status.GRADED) == StudentGradeItemScore.Status.GRADED:
            validate_grade_score(serializer.validated_data.get('raw_score'), item.points_possible)
        score = serializer.save(grade_item=item, student=student)
        score_change(self.request.user, item, student.pk, 'MARK', {}, score_values(score)).save()

    @transaction.atomic
    def perform_update(self, serializer):
        original = serializer.instance
        item = serializer.validated_data.get('grade_item', original.grade_item)
        student = serializer.validated_data.get('student', original.student)
        allowed = managed_schedules_for(self.request.user).filter(pk__in=(item.schedule_id, original.grade_item.schedule_id)).order_by().values('pk')
        list(SubjectSchedule.objects.filter(pk__in=allowed).select_for_update().order_by('pk').values_list('pk', flat=True))
        self.editable_item(original.grade_item_id, original.student_id)
        item, student = self.editable_item(item.pk, student.pk)
        score = get_object_or_404(StudentGradeItemScore.objects.select_for_update(), pk=original.pk)
        if score.origin != StudentGradeItemScore.Origin.MANUAL or item.source_type != GradeItemSourceType.MANUAL:
            raise serializers.ValidationError({'grade_item': 'Use the source workflow or the override actions.'})
        before = score_values(score)
        if serializer.validated_data.get('status', score.status) == StudentGradeItemScore.Status.GRADED:
            validate_grade_score(serializer.validated_data.get('raw_score', score.raw_score), item.points_possible)
        serializer.instance = score
        updated = serializer.save(grade_item=item, student=student)
        after = score_values(updated)
        if before != after:
            score_change(self.request.user, item, student.pk, 'MARK', before, after).save()

    @transaction.atomic
    def perform_destroy(self, score):
        item, student = self.editable_item(score.grade_item_id, score.student_id)
        score = StudentGradeItemScore.objects.select_for_update().get(pk=score.pk)
        if score.origin != StudentGradeItemScore.Origin.MANUAL:
            raise serializers.ValidationError({'detail': 'Use the override actions to clear this score.'})
        before = score_values(score)
        score.delete()
        score_change(self.request.user, item, student.pk, 'CLEAR', before, {}).save()

    def get_queryset(self):
        queryset = StudentGradeItemScore.objects.select_related(
            'grade_item',
            'grade_item__grade_category',
            'grade_item__grade_category__subject',
            'grade_item__schedule',
            'student',
        )

        if self.request.user.is_admin_teacher:
            if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
                return queryset.filter(grade_item__schedule__in=managed_schedules_for(self.request.user))
            return queryset

        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.none()

        return queryset.filter(student=self.request.user, grade_item__schedule__grade_release_pilot__isnull=True).filter(
            Q(grade_item__schedule__isnull=True)
            | Q(
                grade_item__schedule__students__student=self.request.user,
                grade_item__schedule__students__is_active=True,
                grade_item__schedule__is_active=True,
            ),
        ).distinct()

    def editable_item(self, item_id, student_id):
        from .serializers import validate_schedule_student

        item = get_object_or_404(GradeItem, pk=item_id)
        if not item.schedule_id:
            raise serializers.ValidationError({'grade_item': 'Assign the item to a class before recording scores.'})
        schedule = get_managed_schedule_or_404(self.request.user, item.schedule_id, SubjectSchedule.objects.select_for_update())
        student = get_object_or_404(User, pk=student_id)
        validate_schedule_student(schedule, student)
        return get_object_or_404(GradeItem.objects.select_for_update(of=('self',)).order_by(), pk=item.pk, schedule=schedule), student

    def locked_score(self):
        score = self.get_object()
        self.editable_item(score.grade_item_id, score.student_id)
        return get_object_or_404(self.get_queryset().select_for_update(of=('self',)), pk=score.pk)

    @action(detail=False, methods=['post'])
    @transaction.atomic
    def excuse(self, request):
        try:
            item_id = int(request.data.get('grade_item'))
            student_id = int(request.data.get('student'))
        except (TypeError, ValueError):
            raise serializers.ValidationError({'detail': 'Select a valid item and student.'})
        item, student = self.editable_item(item_id, student_id)
        reason = validate_score_reason(request.data.get('reason'))
        before = score_values(StudentGradeItemScore.objects.filter(grade_item=item, student=student).first())
        score, _ = StudentGradeItemScore.objects.update_or_create(
            grade_item=item,
            student=student,
            defaults={
                'raw_score': None,
                'status': StudentGradeItemScore.Status.EXCUSED,
                'origin': StudentGradeItemScore.Origin.OVERRIDE,
                'override_reason': reason,
                'remarks': reason,
            },
        )
        score_change(request.user, item, student.id, 'EXCUSE', before, score_values(score)).save()
        return Response(self.get_serializer(score).data)

    @action(detail=True, methods=['post'])
    @transaction.atomic
    def override(self, request, pk=None):
        score = self.locked_score()
        before = score_values(score)
        score.origin = StudentGradeItemScore.Origin.OVERRIDE
        score.override_reason = validate_score_reason(request.data.get('reason'), maximum=240)
        score.raw_score = validate_grade_score(request.data.get('raw_score'), score.grade_item.points_possible)
        score.status = StudentGradeItemScore.Status.GRADED
        score.save()
        score_change(request.user, score.grade_item, score.student_id, 'OVERRIDE', before, score_values(score)).save()
        return Response(self.get_serializer(score).data)

    @action(detail=True, methods=['post'], url_path='clear-override')
    @transaction.atomic
    def clear_override(self, request, pk=None):
        from .services import recompute_student_category_from_items
        from .source_sync import sync_grade_items_for_students

        score = self.locked_score()
        if score.origin != StudentGradeItemScore.Origin.OVERRIDE:
            return Response({'detail': 'This score is not overridden.'}, status=400)
        item = score.grade_item
        student = score.student
        before = score_values(score)
        score.delete()
        if item.source_type != GradeItemSourceType.MANUAL:
            sync_grade_items_for_students(GradeItem.objects.filter(pk=item.pk), [student.pk])
            recompute_student_category_from_items(student, item.grade_category, item.schedule)
        restored = StudentGradeItemScore.objects.filter(grade_item=item, student=student).first()
        score_change(request.user, item, student.id, 'CLEAR_OVERRIDE', before, score_values(restored)).save()
        return Response(self.get_serializer(restored).data if restored else {'detail': 'Score is pending.'})

    @action(detail=False, methods=['post'], url_path='batch')
    def batch(self, request):
        return PeriodGradeViewSet._apply_score_batch(self, request)


class PeriodGradeViewSet(viewsets.ModelViewSet):
    serializer_class = PeriodGradeSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    def get_queryset(self):
        queryset = PeriodGrade.objects.select_related('schedule', 'subject', 'student')

        if self.request.user.is_admin_teacher:
            if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
                return queryset.filter(schedule__in=managed_schedules_for(self.request.user))
            return queryset

        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.none()

        return queryset.filter(student=self.request.user, schedule__grade_release_pilot__isnull=True).filter(
            Q(schedule__isnull=True)
            | Q(
                schedule__students__student=self.request.user,
                schedule__students__is_active=True,
                schedule__is_active=True,
            ),
        ).distinct()

    def _apply_score_batch(self, request):
        from .batch_scores import apply_score_batch

        result = apply_score_batch(request.user, request.data.get('changes'))
        return Response({
            'updated': self.get_serializer(result['updated'], many=True).data,
            'deleted': result['deleted'],
            'updated_count': len(result['updated']),
            'deleted_count': len(result['deleted']),
        })



class FinalGradeViewSet(viewsets.ModelViewSet):
    serializer_class = FinalGradeSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    def get_queryset(self):
        queryset = FinalGrade.objects.select_related('schedule', 'subject', 'student')

        if self.request.user.is_admin_teacher:
            if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
                return queryset.filter(schedule__in=managed_schedules_for(self.request.user))
            return queryset

        if settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.none()

        return queryset.filter(student=self.request.user, schedule__grade_release_pilot__isnull=True).filter(
            Q(schedule__isnull=True)
            | Q(
                schedule__students__student=self.request.user,
                schedule__students__is_active=True,
                schedule__is_active=True,
            ),
        ).distinct()
