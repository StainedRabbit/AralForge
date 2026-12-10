from django.db.models.signals import post_delete, post_save, pre_delete
from django.db import transaction
from django.dispatch import receiver
from django.utils import timezone

from attendance.models import AttendanceRecord, AttendanceSession
from learning_modules.models import (
    ModuleActivity, ModuleActivityAttempt, ModuleActivitySubmission,
)
from subjects.models import ScheduleStudent, Subject

from .models import GradeCategory, GradeItem, GradeItemSourceType, GradingTemplate, SubjectGradingPolicy
from .source_sync import clear_automatic_scores, sync_activity_attempt_target, sync_items


@receiver(post_save, sender=Subject)
def apply_default_grading_template(sender, instance, created, **kwargs):
    if not created:
        return

    template = GradingTemplate.objects.filter(is_default=True).first()

    if template:
        template.apply_to_subject(instance)
    else:
        SubjectGradingPolicy.objects.get_or_create(subject=instance)


RECOMPUTE_INLINE_LIMIT = 250


def recompute_subject_students_now(subject, job=None):
    from .services import recompute_student_categories_bulk

    processed = 0
    categories = list(GradeCategory.objects.filter(subject=subject).only('id'))
    schedules = subject.schedules.filter(is_active=True)
    for schedule in schedules:
        student_ids = list(schedule.students.filter(is_active=True).values_list('student_id', flat=True))
        for start in range(0, len(student_ids), 250):
            batch = student_ids[start:start + 250]
            recompute_student_categories_bulk({
                (student_id, category.id, schedule.id)
                for student_id in batch
                for category in categories
            })
            processed += len(batch)
            if job:
                job.progress = processed
                job.save(update_fields=('progress',))
    return processed


def recompute_subject_students(subject):
    enrollment_count = ScheduleStudent.objects.filter(
        schedule__subject=subject,
        schedule__is_active=True,
        is_active=True,
    ).count()
    if enrollment_count <= RECOMPUTE_INLINE_LIMIT:
        return recompute_subject_students_now(subject)

    from jobs.models import BackgroundJob
    from jobs.tasks import enqueue, recalculate_subject_grades

    return enqueue(
        recalculate_subject_grades,
        job_type=BackgroundJob.Type.GRADE_RECALCULATION,
        payload={'subject_id': subject.id},
        total=enrollment_count,
        idempotency_key=f'grade-recalculation:subject:{subject.id}',
    )


@receiver(post_save, sender=SubjectGradingPolicy)
def recompute_after_policy_change(sender, instance, **kwargs):
    recompute_subject_students(instance.subject)


@receiver(post_save, sender=GradeCategory)
def recompute_after_category_change(sender, instance, **kwargs):
    recompute_subject_students(instance.subject)


@receiver(post_save, sender=ScheduleStudent)
def initialize_enrollment_grades(sender, instance, **kwargs):
    if not instance.is_active:
        return
    from .services import recompute_all_for_student
    from .source_sync import sync_grade_item

    for item in instance.schedule.grade_items.exclude(source_type=GradeItemSourceType.MANUAL):
        sync_grade_item(item)
    recompute_all_for_student(instance.student, instance.schedule)


def initialize_enrollment_grades_bulk(schedule, student_ids):
    """Apply enrollment grade initialization once for a roster-import batch."""
    from .services import recompute_student_categories_bulk
    from .source_sync import sync_grade_items_for_students

    student_ids = {int(student_id) for student_id in student_ids}
    if not student_ids:
        return
    sync_grade_items_for_students(
        schedule.grade_items.exclude(source_type=GradeItemSourceType.MANUAL),
        student_ids,
    )
    category_ids = list(GradeCategory.objects.filter(subject=schedule.subject).values_list('id', flat=True))
    recompute_student_categories_bulk({
        (student_id, category_id, schedule.id)
        for student_id in student_ids
        for category_id in category_ids
    })


def _items_for_source(source_type, field, source_id):
    return GradeItem.objects.filter(source_type=source_type, **{field: source_id})


def sync_student_source(items, student_id):
    from .services import recompute_student_categories_bulk
    from .source_sync import sync_grade_items_for_students

    schedules = ScheduleStudent.objects.filter(student_id=student_id, is_active=True, schedule__is_active=True).values('schedule_id')
    items = items.filter(schedule_id__in=schedules)
    affected = {
        (student_id, category_id, schedule_id)
        for category_id, schedule_id in items.values_list('grade_category_id', 'schedule_id')
    }
    if affected:
        with transaction.atomic():
            sync_grade_items_for_students(items, [student_id])
            recompute_student_categories_bulk(affected)


@receiver(post_save, sender=ModuleActivityAttempt)
@receiver(post_delete, sender=ModuleActivityAttempt)
def sync_interactive_activity_scores(sender, instance, update_fields=None, **kwargs):
    grading_fields = {'score', 'max_score', 'submitted_at', 'status'}
    if update_fields is not None and not grading_fields.intersection(update_fields):
        return
    if instance.status != ModuleActivityAttempt.Status.SUBMITTED:
        return
    sync_activity_attempt_target(instance)


@receiver(post_save, sender=ModuleActivitySubmission)
@receiver(post_delete, sender=ModuleActivitySubmission)
def sync_manual_activity_scores(sender, instance, **kwargs):
    sync_student_source(_items_for_source(GradeItemSourceType.MODULE_ACTIVITY, 'module_activity_id', instance.activity_id), instance.student_id)


@receiver(post_save, sender=AttendanceRecord)
@receiver(post_delete, sender=AttendanceRecord)
def sync_attendance_scores(sender, instance, **kwargs):
    sync_student_source(_items_for_source(GradeItemSourceType.ATTENDANCE, 'attendance_session_id', instance.session_id), instance.student_id)


SOURCE_MODELS = {
    ModuleActivity: (GradeItemSourceType.MODULE_ACTIVITY, 'module_activity_id'),
    AttendanceSession: (GradeItemSourceType.ATTENDANCE, 'attendance_session_id'),
}


@receiver(post_save, sender=ModuleActivity)
@receiver(post_save, sender=AttendanceSession)
def sync_source_metadata(sender, instance, update_fields=None, **kwargs):
    metadata_fields = {'title', 'date', 'points_possible', 'activity_type'}
    if update_fields is not None and not metadata_fields.intersection(update_fields):
        return
    source_type, field = SOURCE_MODELS[sender]
    items = _items_for_source(source_type, field, instance.pk)
    title = str(getattr(instance, 'title', '') or getattr(instance, 'date', ''))
    items.update(title=title, points_possible=instance.points_possible, updated_at=timezone.now())
    items = _items_for_source(source_type, field, instance.pk)
    sync_items(items)
    from .services import recompute_student_categories_bulk

    for item in items.select_related('schedule', 'grade_category'):
        if not item.schedule_id:
            continue
        student_ids = item.schedule.students.filter(is_active=True).values_list('student_id', flat=True)
        recompute_student_categories_bulk({(student_id, item.grade_category_id, item.schedule_id) for student_id in student_ids})


@receiver(pre_delete, sender=ModuleActivity)
@receiver(pre_delete, sender=AttendanceSession)
def clear_deleted_source_scores(sender, instance, **kwargs):
    source_type, field = SOURCE_MODELS[sender]
    clear_automatic_scores(list(_items_for_source(source_type, field, instance.pk)))
