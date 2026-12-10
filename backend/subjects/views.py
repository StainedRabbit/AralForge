from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Count, Q
from django.http import Http404
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response

from accounts.permissions import IsAdmin, IsAdminTeacher, IsAdminTeacherOrReadOnly
from accounts.models import StudentProfile, User
from accounts.services import (
    create_student_account,
)
from config.cache import CachedReferenceListMixin
from jobs.models import BackgroundJob
from jobs.serializers import BackgroundJobSerializer
from jobs.tasks import enqueue, expire_pending_roster_imports

from .models import (
    AdultRosterAttestation,
    ScheduleInstructor,
    ScheduleStudent,
    SchoolYear,
    SchoolYearSemester,
    Subject,
    SubjectSchedule,
)
from .serializers import (
    ScheduleStudentSerializer,
    SchoolYearSemesterSerializer,
    SchoolYearSerializer,
    RosterStudentCreateSerializer,
    ScheduleInstructorSerializer,
    SubjectScheduleSerializer,
    SubjectSerializer,
)
from .roster_import import MAX_ROSTER_IMPORT_ROWS, validate_roster_rows
from .tasks import import_roster_job


class SubjectViewSet(CachedReferenceListMixin, viewsets.ModelViewSet):
    cache_namespace = 'subjects'
    queryset = Subject.objects.all()
    serializer_class = SubjectSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]


class SchoolYearViewSet(CachedReferenceListMixin, viewsets.ModelViewSet):
    cache_namespace = 'school-years'
    queryset = SchoolYear.objects.all()
    serializer_class = SchoolYearSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]


class SchoolYearSemesterViewSet(CachedReferenceListMixin, viewsets.ModelViewSet):
    cache_namespace = 'school-year-semesters'
    queryset = SchoolYearSemester.objects.select_related('school_year')
    serializer_class = SchoolYearSemesterSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]


class SubjectScheduleViewSet(viewsets.ModelViewSet):
    serializer_class = SubjectScheduleSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]

    def get_base_queryset(self):
        queryset = SubjectSchedule.objects.select_related(
            'subject',
            'school_year_semester__school_year',
        )

        if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            queryset = queryset.filter(
                instructors__instructor=self.request.user,
                instructors__is_active=True,
            ).distinct()
        elif not self.request.user.is_admin_teacher:
            queryset = queryset.filter(students__student=self.request.user).distinct()

        return queryset.order_by(
            'school_year_semester_id',
            'subject__code',
            'days',
            'start_time',
            'pk',
        )

    def get_queryset(self):
        queryset = self.get_base_queryset()
        term = self.request.query_params.get('term')
        schedule_status = self.request.query_params.get('status', '').strip().lower()
        search = self.request.query_params.get('search', '').strip()

        if term and term.isdigit():
            queryset = queryset.filter(school_year_semester_id=int(term))
        if schedule_status == 'active':
            queryset = queryset.filter(is_active=True)
        elif schedule_status in {'archived', 'inactive'}:
            queryset = queryset.filter(is_active=False)
        if search:
            queryset = queryset.filter(
                Q(subject__code__icontains=search)
                | Q(subject__name__icontains=search)
                | Q(section__icontains=search)
                | Q(room__icontains=search)
                | Q(days__icontains=search),
            )

        return queryset

    def list(self, request, *args, **kwargs):
        queryset = self.filter_queryset(self.get_queryset())
        if 'limit' not in request.query_params:
            return Response(self.get_serializer(queryset, many=True).data)

        limit = bounded_int(request.query_params.get('limit'), default=50, maximum=100)
        offset = bounded_int(request.query_params.get('offset'), default=0)
        count = queryset.count()
        results = queryset[offset:offset + limit]
        return Response({
            'count': count,
            'next': offset + limit if offset + limit < count else None,
            'previous': max(offset - limit, 0) if offset else None,
            'results': self.get_serializer(results, many=True).data,
        })

    def perform_create(self, serializer):
        schedule = serializer.save(created_by=self.request.user, updated_by=self.request.user)
        if settings.ADVANCED_PRIVACY_FEATURES and self.request.user.role == User.Role.TEACHER:
            ScheduleInstructor.objects.create(
                schedule=schedule,
                instructor=self.request.user,
                assigned_by=self.request.user,
            )
        elif settings.ADVANCED_PRIVACY_FEATURES:
            # This launch has one teacher. Preserve the explicit assignment
            # boundary while avoiding a separate teacher-management workflow.
            teachers = User.objects.filter(role=User.Role.TEACHER, is_active=True)[:2]
            if len(teachers) == 1:
                ScheduleInstructor.objects.create(
                    schedule=schedule,
                    instructor=teachers[0],
                    assigned_by=self.request.user,
                )

    def perform_update(self, serializer):
        next_active = serializer.validated_data.get('is_active', serializer.instance.is_active)
        archive_fields = {}
        if serializer.instance.is_active and not next_active:
            archive_fields = {
                'archived_at': timezone.now(),
                'archived_by': self.request.user,
            }
        elif not serializer.instance.is_active and next_active:
            archive_fields = {'archived_at': None, 'archived_by': None}
        serializer.save(updated_by=self.request.user, **archive_fields)

    def destroy(self, request, *args, **kwargs):
        schedule = self.get_object()
        dependencies = schedule_dependency_counts(schedule)
        if dependencies:
            return Response(
                {
                    'detail': 'Archive this class instead. Used classes cannot be permanently deleted.',
                    'dependencies': dependencies,
                },
                status=status.HTTP_409_CONFLICT,
            )
        return super().destroy(request, *args, **kwargs)

    @action(detail=True, methods=['post'])
    def archive(self, request, pk=None):
        schedule = self.get_object()
        schedule.archive(request.user)
        return Response(self.get_serializer(schedule).data)

    @action(detail=True, methods=['post'])
    def restore(self, request, pk=None):
        schedule = self.get_object()
        serializer = self.get_serializer(schedule, data={'is_active': True}, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save(
            is_active=True,
            archived_at=None,
            archived_by=None,
            updated_by=request.user,
        )
        return Response(serializer.data)

    @action(detail=True, methods=['get'])
    def roster(self, request, pk=None):
        # Roster filters such as `status` and `search` apply to enrollments, not
        # to the parent schedule selected by this detail action.
        schedule = get_object_or_404(self.get_base_queryset(), pk=pk)
        self.check_object_permissions(request, schedule)
        include_search_fields = request.query_params.get('include_search_fields') == '1'
        view = request.query_params.get('view', '').strip().lower()
        if view not in {'', 'directory', 'grades'}:
            raise serializers.ValidationError({'view': 'Use directory or grades.'})
        teacher_view = request.user.is_admin_teacher
        if not teacher_view and (include_search_fields or view == 'grades'):
            raise PermissionDenied('Only teachers and administrators can view grading rosters and roster search fields.')
        queryset = self.filtered_roster(schedule, request)
        all_enrollments = schedule.students.all()
        if not teacher_view:
            queryset = queryset.filter(student=request.user)
            all_enrollments = all_enrollments.filter(student=request.user)
        totals = all_enrollments.aggregate(
            total=Count('id'), active=Count('id', filter=Q(is_active=True)),
        )
        total_count = totals['total']
        active_count = totals['active']
        count = queryset.count()
        limit = bounded_int(request.query_params.get('limit'), default=50, maximum=100)
        offset = bounded_int(request.query_params.get('offset'), default=0)
        enrollments = list(queryset[offset:offset + limit])
        summaries = grade_summaries(schedule, enrollments) if teacher_view and view != 'directory' else {}
        results = []
        for enrollment in enrollments:
            if view == 'grades':
                results.append({'student': enrollment.student_id,
                                'grade_summary': summaries.get(enrollment.student_id, {})})
                continue
            item = ScheduleStudentSerializer(enrollment).data
            item['email'] = enrollment.student.email
            if teacher_view and view != 'directory':
                item['grade_summary'] = summaries.get(enrollment.student_id, {})
            if include_search_fields:
                student = enrollment.student
                item['search_fields'] = [
                    student.first_name, student.middle_name, student.last_name,
                    student.username, item['student_number'],
                ]
            results.append(item)

        return Response({
            'count': count,
            'total_count': total_count,
            'active_count': active_count,
            'inactive_count': total_count - active_count,
            'next': offset + limit if offset + limit < count else None,
            'previous': max(offset - limit, 0) if offset else None,
            'results': results,
        })

    @staticmethod
    def filtered_roster(schedule, request):
        queryset = schedule.students.select_related(
            'student__student_profile', 'schedule__subject',
            'schedule__school_year_semester__school_year',
        )
        enrollment_status = request.query_params.get('status', '').strip().lower()
        search = request.query_params.get('search', '').strip()

        if enrollment_status == 'active':
            queryset = queryset.filter(is_active=True)
        elif enrollment_status == 'inactive':
            queryset = queryset.filter(is_active=False)
        if search:
            queryset = queryset.filter(
                Q(student__first_name__icontains=search) | Q(student__middle_name__icontains=search)
                | Q(student__last_name__icontains=search)
                | Q(student__username__icontains=search)
                | Q(student__student_profile__student_number__icontains=search),
            )

        queryset = queryset.order_by(
            'student__last_name',
            'student__first_name',
            'student__username',
        )
        return queryset

    @action(detail=True, methods=['get'], url_path='detailed-grades-csv', permission_classes=[IsAdminTeacher])
    def detailed_grades_csv(self, request, pk=None):
        from .grade_export import detailed_grades_csv
        schedule = get_object_or_404(self.get_base_queryset(), pk=pk)
        self.check_object_permissions(request, schedule)
        enrollments = self.filtered_roster(schedule, request)
        student = request.query_params.get('student', '')
        if student:
            if not student.isdigit():
                raise serializers.ValidationError({'student': 'Select a valid student.'})
            enrollments = enrollments.filter(student_id=student)
        return detailed_grades_csv(schedule, enrollments)

    @action(detail=True, methods=['get'], url_path='workspace', permission_classes=[IsAdminTeacher])
    def workspace(self, request, pk=None):
        schedule = self.get_object()
        section = request.query_params.get('section', '').strip().lower()
        view = request.query_params.get('view', '').strip().lower()
        if section not in {'attendance', 'scores', 'grades'}:
            raise serializers.ValidationError({
                'section': 'Use attendance, scores, or grades.',
            })

        from accounts.serializers import StudentProfileSerializer, UserSerializer
        from attendance.models import AttendanceRecord, AttendanceSession
        from attendance.serializers import AttendanceRecordSerializer, AttendanceSessionSerializer
        from grades.models import (
            FinalGrade, GradeCategory, GradeItem, PeriodGrade,
            StudentCategoryGrade, StudentGradeItemScore,
        )
        from grades.serializers import (
            FinalGradeSerializer, GradeCategorySerializer, GradeItemSerializer,
            PeriodGradeSerializer, StudentCategoryGradeSerializer,
            StudentGradeItemScoreSerializer, SubjectGradingPolicySerializer,
        )

        context = {'request': request}

        if section == 'attendance' and view in {'take', 'history'}:
            if view == 'take':
                enrollments = list(schedule.students.select_related(
                    'student', 'student__student_profile', 'schedule__subject',
                    'schedule__school_year_semester__school_year',
                ).order_by('student__last_name', 'student__first_name', 'student__username'))
                users = [enrollment.student for enrollment in enrollments]
                profiles = [
                    enrollment.student.student_profile
                    for enrollment in enrollments
                    if hasattr(enrollment.student, 'student_profile')
                ]
                sessions = AttendanceSession.objects.filter(schedule=schedule).values(
                    'id', 'schedule_id', 'date', 'title',
                )
                return Response({
                    'users': UserSerializer(users, many=True, context=context).data,
                    'profiles': StudentProfileSerializer(profiles, many=True, context=context).data,
                    'enrollments': ScheduleStudentSerializer(enrollments, many=True, context=context).data,
                    'attendance_sessions': [
                        {
                            'id': session['id'],
                            'schedule': session['schedule_id'],
                            'date': session['date'],
                            'title': session['title'],
                        }
                        for session in sessions
                    ],
                })

            sessions = AttendanceSession.objects.filter(schedule=schedule).select_related(
                'school_year_semester',
            ).prefetch_related('roster_students').order_by('-date', '-id')
            records = AttendanceRecord.objects.filter(session__schedule=schedule)
            return Response({
                'attendance_sessions': AttendanceSessionSerializer(
                    sessions, many=True, context=context,
                ).data,
                'attendance_records': AttendanceRecordSerializer(
                    records, many=True, context=context,
                ).data,
            })

        if section == 'scores' and view in {'setup', 'sheets'}:
            if view == 'setup':
                categories = GradeCategory.objects.filter(subject=schedule.subject).select_related(
                    'subject', 'template_item',
                )
                return Response({
                    'grade_categories': GradeCategorySerializer(
                        categories, many=True, context=context,
                    ).data,
                    'active_student_count': schedule.students.filter(is_active=True).count(),
                })

            items = GradeItem.objects.filter(schedule=schedule).filter(
                Q(source_type='MANUAL')
                | Q(
                    source_type='MODULE_ACTIVITY',
                    module_activity__activity_type='INTERACTIVE',
                    module_activity__lesson__isnull=False,
                    module_activity__is_published=True,
                )
            ).select_related('grade_category__subject', 'module_activity')
            return Response({
                'grade_items': GradeItemSerializer(items, many=True, context=context).data,
            })

        if view:
            raise serializers.ValidationError({
                'view': 'Use take or history for attendance, or setup or sheets for scores.',
            })

        roster = schedule.students.all()
        student = request.query_params.get('student')
        if section in {'grades', 'attendance'} and student:
            if not student.isdigit():
                raise serializers.ValidationError({'student': 'Select a valid student.'})
            roster = roster.filter(student_id=student)
            if not roster.exists():
                raise serializers.ValidationError({'student': 'This student is not enrolled in the class.'})
        enrollments = list(roster.select_related(
            'student', 'student__student_profile', 'schedule__subject',
            'schedule__school_year_semester__school_year',
        ).order_by('student__last_name', 'student__first_name', 'student__username'))
        student_ids = [enrollment.student_id for enrollment in enrollments]
        users = [enrollment.student for enrollment in enrollments]
        profiles = [
            enrollment.student.student_profile
            for enrollment in enrollments
            if hasattr(enrollment.student, 'student_profile')
        ]
        payload = {
            'users': UserSerializer(users, many=True, context=context).data,
            'profiles': StudentProfileSerializer(profiles, many=True, context=context).data,
            'enrollments': ScheduleStudentSerializer(enrollments, many=True, context=context).data,
            'attendance_sessions': [],
            'attendance_records': [],
            'grade_categories': [],
            'grade_items': [],
            'grade_item_scores': [],
            'category_grades': [],
            'period_grades': [],
            'final_grades': [],
        }

        if section == 'attendance':
            sessions = AttendanceSession.objects.filter(schedule=schedule)
            payload['attendance_sessions'] = (
                list(sessions.values('id', 'date', 'title')) if student else
                AttendanceSessionSerializer(sessions, many=True, context=context).data
            )
            records = AttendanceRecord.objects.filter(session__schedule=schedule)
            if student:
                records = records.filter(student_id=student)
            payload['attendance_records'] = AttendanceRecordSerializer(
                records,
                many=True,
                context=context,
            ).data
            response = Response(payload)
            if student:
                response['Cache-Control'] = 'private, no-store'
            return response

        categories = GradeCategory.objects.filter(subject=schedule.subject)
        items = GradeItem.objects.filter(schedule=schedule).select_related(
            'grade_category', 'module_activity', 'attendance_session',
        )
        payload['grade_categories'] = GradeCategorySerializer(
            categories, many=True, context=context,
        ).data
        payload['grade_items'] = GradeItemSerializer(
            items, many=True, context=context,
        ).data
        if section == 'scores':
            return Response(payload)

        payload.update({
            'grade_policy': SubjectGradingPolicySerializer(getattr(schedule.subject, 'grading_policy', None)).data,
            'grade_item_scores': StudentGradeItemScoreSerializer(
                StudentGradeItemScore.objects.filter(
                    grade_item__schedule=schedule, student_id__in=student_ids,
                ).select_related('grade_item__grade_category__subject', 'grade_item__schedule', 'student'),
                many=True, context=context,
            ).data,
            'category_grades': StudentCategoryGradeSerializer(
                StudentCategoryGrade.objects.filter(schedule=schedule, student_id__in=student_ids)
                .select_related('schedule', 'subject', 'student', 'grade_category'),
                many=True, context=context,
            ).data,
            'period_grades': PeriodGradeSerializer(
                PeriodGrade.objects.filter(schedule=schedule, student_id__in=student_ids)
                .select_related('schedule', 'subject', 'student'),
                many=True, context=context,
            ).data,
            'final_grades': FinalGradeSerializer(
                FinalGrade.objects.filter(schedule=schedule, student_id__in=student_ids)
                .select_related('schedule', 'subject', 'student'),
                many=True, context=context,
            ).data,
        })
        response = Response(payload)
        if student:
            response['Cache-Control'] = 'private, no-store'
        return response

    @action(detail=True, methods=['post'], url_path='enroll-students')
    def enroll_students(self, request, pk=None):
        schedule = self.get_object()
        require_adult_roster_attestation(schedule)
        student_ids = request.data.get('student_ids')
        if not isinstance(student_ids, list) or not student_ids:
            raise serializers.ValidationError({'student_ids': 'Select at least one student.'})

        try:
            normalized_ids = list(dict.fromkeys(int(value) for value in student_ids))
        except (TypeError, ValueError) as error:
            raise serializers.ValidationError({'student_ids': 'Student IDs must be integers.'}) from error

        students = list(User.objects.filter(id__in=normalized_ids, role=User.Role.STUDENT))
        found_ids = {student.id for student in students}
        missing_ids = [student_id for student_id in normalized_ids if student_id not in found_ids]
        if missing_ids:
            raise serializers.ValidationError({'student_ids': f'Unknown student IDs: {missing_ids}.'})

        result = enroll_users(schedule, students, request.user)
        return Response(result)

    @action(detail=True, methods=['post'], url_path='create-student')
    @transaction.atomic
    def create_student(self, request, pk=None):
        schedule = self.get_object()
        require_adult_roster_attestation(schedule)
        if not schedule.is_active:
            return Response(
                {'detail': 'Restore this class before adding a new student.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        serializer = RosterStudentCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        student_number = serializer.validated_data['student_number']
        existing_profile = (
            StudentProfile.objects.select_for_update()
            .select_related('user')
            .filter(student_number__iexact=student_number)
            .first()
        )
        if existing_profile:
            return existing_roster_student_response(schedule, existing_profile)

        username_conflict = User.objects.filter(username__iexact=student_number).exists()
        if username_conflict:
            return Response({
                'code': 'student_unavailable',
                'detail': 'This student number conflicts with an existing account. Review it in Student Management.',
            }, status=status.HTTP_409_CONFLICT)

        profile = create_student_account(
            student_number=student_number,
            first_name=serializer.validated_data['first_name'],
            middle_name=serializer.validated_data.get('middle_name', ''),
            last_name=serializer.validated_data['last_name'],
            email=serializer.validated_data.get('email', ''),
            is_active=True,
        )
        enrollment = ScheduleStudent.objects.create(
            schedule=schedule,
            student=profile.user,
            added_by=request.user,
        )
        return Response({
            'student': roster_student_metadata(profile, 'active'),
            'enrollment': ScheduleStudentSerializer(
                enrollment,
                context=self.get_serializer_context(),
            ).data,
            'credentials': {
                'username': profile.student_number,
                'temporary_password': profile.student_number,
                'must_change_password': True,
            },
        }, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=['post'], url_path='import-roster')
    def import_roster(self, request, pk=None):
        schedule = self.get_object()
        require_adult_roster_attestation(schedule)
        rows = request.data.get('rows')
        dry_run = bool(request.data.get('dry_run', False))
        if not isinstance(rows, list) or not rows:
            raise serializers.ValidationError({'rows': 'Provide at least one roster row.'})
        if len(rows) > MAX_ROSTER_IMPORT_ROWS:
            raise serializers.ValidationError({'rows': 'Roster imports are limited to 1,000 rows.'})

        validation = validate_roster_rows(schedule, rows)
        preview = validation.preview
        if dry_run:
            return Response(preview)
        if not preview['valid']:
            return Response(preview, status=status.HTTP_400_BAD_REQUEST)

        with transaction.atomic():
            SubjectSchedule.objects.select_for_update().get(pk=schedule.id)
            job = enqueue(
                import_roster_job,
                job_type=BackgroundJob.Type.IMPORT,
                owner=request.user,
                payload={
                    'schedule_id': schedule.id,
                    'actor_id': request.user.id,
                    'rows': validation.rows,
                },
                total=len(validation.rows),
                idempotency_key=f'roster-import:{schedule.id}',
                dispatch_failure_payload={'schedule_id': schedule.id},
            )
        if job.owner_id != request.user.id:
            return Response(
                {'detail': 'Another teacher is already importing this roster.'},
                status=status.HTTP_409_CONFLICT,
            )
        job.refresh_from_db()
        if job.status == BackgroundJob.Status.FAILED and 'rows' in job.payload:
            job.payload = {'schedule_id': schedule.id}
            job.save(update_fields=('payload',))
        return Response(
            {**preview, 'job': BackgroundJobSerializer(job).data},
            status=status.HTTP_202_ACCEPTED,
        )

    @action(detail=True, methods=['get'], url_path='roster-import-status')
    def roster_import_status(self, request, pk=None):
        schedule = self.get_object()
        expire_pending_roster_imports(BackgroundJob.objects.filter(
            owner=request.user,
            idempotency_key=f'roster-import:{schedule.id}',
        ))
        cutoff = timezone.now() - timedelta(days=1)
        job = BackgroundJob.objects.filter(
            job_type=BackgroundJob.Type.IMPORT,
            owner=request.user,
            idempotency_key=f'roster-import:{schedule.id}',
            created_at__gte=cutoff,
        ).first()
        return Response({
            'job': BackgroundJobSerializer(job).data if job else None,
        })

    @action(detail=True, methods=['post'], url_path='attest-adult-roster', permission_classes=[IsAdmin])
    def attest_adult_roster(self, request, pk=None):
        if not settings.ADVANCED_PRIVACY_FEATURES:
            raise Http404
        schedule = self.get_object()
        if request.data.get('confirmed') is not True:
            raise serializers.ValidationError({
                'confirmed': 'Confirm that every invited student in this class is institutionally verified as at least 18.',
            })
        attestation = AdultRosterAttestation.objects.filter(
            schedule=schedule, revoked_at__isnull=True,
        ).first()
        if not attestation:
            attestation = AdultRosterAttestation.objects.create(
                schedule=schedule,
                attested_by=request.user,
            )
        from .serializers import AdultRosterAttestationSerializer
        return Response(AdultRosterAttestationSerializer(attestation).data)

    @action(detail=True, methods=['post'], url_path='revoke-adult-roster-attestation', permission_classes=[IsAdmin])
    def revoke_adult_roster_attestation(self, request, pk=None):
        if not settings.ADVANCED_PRIVACY_FEATURES:
            raise Http404
        schedule = self.get_object()
        reason = str(request.data.get('reason', '')).strip()
        if len(reason) < 10:
            raise serializers.ValidationError({'reason': 'Provide a reason for revoking the adult-roster attestation.'})
        attestation = get_object_or_404(
            AdultRosterAttestation,
            schedule=schedule,
            revoked_at__isnull=True,
        )
        attestation.revoked_at = timezone.now()
        attestation.revoked_by = request.user
        attestation.revocation_reason = reason
        attestation.save(update_fields=['revoked_at', 'revoked_by', 'revocation_reason'])
        schedule.students.filter(is_active=True).update(
            is_active=False,
            deactivated_at=timezone.now(),
            deactivated_by=request.user,
        )
        return Response({'detail': 'The attestation was revoked and active enrollments were deactivated.'})


class ScheduleStudentViewSet(viewsets.ModelViewSet):
    serializer_class = ScheduleStudentSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    cursor_ordering = ('id',)

    def get_queryset(self):
        queryset = ScheduleStudent.objects.select_related(
            'schedule__subject',
            'schedule__school_year_semester__school_year',
            'student__student_profile',
        )

        if self.request.user.role == User.Role.TEACHER and settings.REAL_STUDENT_PRIVACY_ENFORCEMENT:
            return queryset.filter(
                schedule__instructors__instructor=self.request.user,
                schedule__instructors__is_active=True,
            ).distinct()
        if self.request.user.is_admin_teacher:
            return queryset

        return queryset.filter(student=self.request.user)

    def perform_create(self, serializer):
        require_adult_roster_attestation(serializer.validated_data['schedule'])
        serializer.save(added_by=self.request.user)

    def perform_update(self, serializer):
        next_active = serializer.validated_data.get('is_active', serializer.instance.is_active)
        audit_fields = {}
        if serializer.instance.is_active and not next_active:
            audit_fields = {
                'deactivated_at': timezone.now(),
                'deactivated_by': self.request.user,
            }
        elif not serializer.instance.is_active and next_active:
            audit_fields = {'deactivated_at': None, 'deactivated_by': None}
        serializer.save(**audit_fields)

    def destroy(self, request, *args, **kwargs):
        enrollment = self.get_object()
        enrollment.set_active(False, request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


def bounded_int(value, default=0, maximum=None):
    try:
        number = max(int(value), 0)
    except (TypeError, ValueError):
        number = default
    return min(number, maximum) if maximum is not None else number


def require_adult_roster_attestation(schedule):
    if (
        settings.REAL_STUDENT_PRIVACY_ENFORCEMENT
        and not schedule.adult_roster_attestations.filter(revoked_at__isnull=True).exists()
    ):
        raise serializers.ValidationError({
            'schedule': 'An administrator must verify the adult roster before student accounts or enrollments are added.',
        })


class ScheduleInstructorViewSet(viewsets.ModelViewSet):
    serializer_class = ScheduleInstructorSerializer
    permission_classes = [IsAdminTeacherOrReadOnly]
    http_method_names = ['get', 'post', 'patch', 'head', 'options']

    def get_queryset(self):
        queryset = ScheduleInstructor.objects.select_related('schedule', 'instructor', 'assigned_by')
        if self.request.user.role == User.Role.ADMIN or self.request.user.is_superuser:
            return queryset
        if self.request.user.role == User.Role.TEACHER:
            return queryset.filter(instructor=self.request.user)
        return queryset.none()

    def perform_create(self, serializer):
        if self.request.user.role != User.Role.ADMIN and not self.request.user.is_superuser:
            raise PermissionDenied('Only administrators may assign instructors.')
        assignment = serializer.save(assigned_by=self.request.user)
        assignment.full_clean()

    def perform_update(self, serializer):
        if self.request.user.role != User.Role.ADMIN and not self.request.user.is_superuser:
            raise PermissionDenied('Only administrators may update instructor assignments.')
        active = serializer.validated_data.get('is_active', serializer.instance.is_active)
        serializer.save(deactivated_at=None if active else timezone.now())


def schedule_dependency_counts(schedule):
    dependencies = {}
    for relation in schedule._meta.related_objects:
        accessor = relation.get_accessor_name()
        related = getattr(schedule, accessor, None)
        if related is None or not hasattr(related, 'count'):
            continue
        count = related.count()
        if count:
            dependencies[accessor] = count
    return dependencies


def roster_student_metadata(profile, enrollment_status):
    return {
        'id': profile.user_id,
        'display_name': profile.user.get_display_name(),
        'student_number': profile.student_number,
        'enrollment_status': enrollment_status,
    }


def existing_roster_student_response(schedule, profile):
    user = profile.user
    if user.role != User.Role.STUDENT or not user.is_active or not profile.is_active:
        return Response({
            'code': 'student_unavailable',
            'detail': 'This student account is disabled and must be reviewed in Student Management.',
            'student': roster_student_metadata(profile, 'unavailable'),
        }, status=status.HTTP_409_CONFLICT)

    enrollment = (
        ScheduleStudent.objects.select_for_update()
        .filter(schedule=schedule, student=user)
        .first()
    )
    if enrollment and enrollment.is_active:
        enrollment_status = 'active'
        detail = 'This student is already active in the roster.'
    elif enrollment:
        enrollment_status = 'inactive'
        detail = 'This student already exists and can be reactivated.'
    else:
        enrollment_status = 'not_enrolled'
        detail = 'This student already exists and can be added to this class.'

    return Response({
        'code': 'student_exists',
        'detail': detail,
        'student': roster_student_metadata(profile, enrollment_status),
    }, status=status.HTTP_409_CONFLICT)


@transaction.atomic
def enroll_users(schedule, students, actor):
    added = 0
    reactivated = 0
    already_active = 0
    existing = {
        enrollment.student_id: enrollment
        for enrollment in ScheduleStudent.objects.select_for_update().filter(
            schedule=schedule,
            student__in=students,
        )
    }
    for student in students:
        enrollment = existing.get(student.id)
        if enrollment and enrollment.is_active:
            already_active += 1
        elif enrollment:
            enrollment.set_active(True, actor)
            reactivated += 1
        else:
            ScheduleStudent.objects.create(
                schedule=schedule,
                student=student,
                added_by=actor,
            )
            added += 1
    return {
        'added_count': added,
        'reactivated_count': reactivated,
        'already_active_count': already_active,
    }


def grade_summaries(schedule, enrollments):
    from grades.models import FinalGrade, PeriodGrade

    student_ids = [enrollment.student_id for enrollment in enrollments]
    summaries = {student_id: {} for student_id in student_ids}
    for grade in PeriodGrade.objects.filter(schedule=schedule, student_id__in=student_ids):
        summaries[grade.student_id][grade.grading_period.lower()] = grade.raw_score
    for grade in FinalGrade.objects.filter(schedule=schedule, student_id__in=student_ids):
        summaries[grade.student_id].update({
            'prelim': grade.prelim_grade,
            'midterm': grade.midterm_grade,
            'prefinal': grade.prefinal_grade,
            'final': grade.final_period_grade,
            'overall': grade.final_grade,
            'remarks': grade.remarks,
        })
    return summaries
