from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework import serializers
from rest_framework.exceptions import APIException, PermissionDenied

from accounts.models import User
from subjects.models import ScheduleStudent, SubjectSchedule
from subjects.access import managed_schedules_for

from .history import score_change, score_values
from .models import GradeChange, GradeItem, GradeItemSourceType, StudentGradeItemScore
from .score_validation import validate_grade_score, validate_score_reason
from .services import recompute_student_categories_bulk


class GradeScoreConflict(APIException):
    status_code = 409
    default_code = 'grade_score_conflict'


def revision_matches(value, timestamp):
    if value is None:
        return timestamp is None
    if not isinstance(value, str):
        return False
    try:
        return parse_datetime(value) == timestamp
    except ValueError:
        return False


@transaction.atomic
def apply_score_batch(user, changes):
    if not user.is_admin_teacher:
        raise PermissionDenied('Only teachers can record gradebook scores.')
    if not isinstance(changes, list) or not changes:
        raise serializers.ValidationError({'changes': 'Provide at least one score change.'})
    if len(changes) > 500:
        raise serializers.ValidationError({'changes': 'A batch is limited to 500 score changes.'})

    normalized = []
    errors = {}
    seen = set()
    item_ids = set()
    student_ids = set()
    for index, change in enumerate(changes):
        if not isinstance(change, dict):
            errors[str(index)] = {'detail': 'Each change must be an object.'}
            continue
        try:
            item_id = int(change.get('grade_item'))
            student_id = int(change.get('student'))
        except (TypeError, ValueError):
            errors[str(index)] = {'detail': 'grade_item and student must be integers.'}
            continue
        operation = str(change.get('operation') or 'upsert').strip().lower()
        if operation not in {'upsert', 'delete', 'override'}:
            errors[str(index)] = {'operation': 'Use upsert, delete, or override.'}
            continue
        key = (item_id, student_id)
        if key in seen:
            errors[str(index)] = {'detail': 'This score appears more than once in the batch.'}
            continue
        seen.add(key)
        item_ids.add(item_id)
        student_ids.add(student_id)
        normalized.append((index, operation, item_id, student_id, change))

    item_queryset = GradeItem.objects.filter(id__in=item_ids, schedule__in=managed_schedules_for(user))
    schedule_ids = list(SubjectSchedule.objects.filter(
        pk__in=item_queryset.values('schedule_id'),
    ).select_for_update().order_by('pk').values_list('pk', flat=True))
    items = {
        item.id: item
        for item in item_queryset.filter(schedule_id__in=schedule_ids).select_for_update(of=('self',)).order_by('pk').select_related(
            'schedule', 'grade_category', 'grade_category__subject',
        )
    }
    students = {student.id: student for student in User.objects.filter(id__in=student_ids)}
    enrolled = set(ScheduleStudent.objects.filter(
        schedule_id__in=schedule_ids, student_id__in=student_ids, is_active=True,
    ).values_list('schedule_id', 'student_id'))
    existing = {
        (score.grade_item_id, score.student_id): score
        for score in StudentGradeItemScore.objects.select_for_update().filter(
            grade_item_id__in=items,
            student_id__in=student_ids,
        ).order_by('grade_item_id', 'student_id')
    }

    prepared = []
    conflicts = {}
    for index, operation, item_id, student_id, change in normalized:
        item = items.get(item_id)
        student = students.get(student_id)
        row_errors = {}
        if not item:
            row_errors['grade_item'] = 'Unknown grade item.'
        elif not item.schedule.is_active:
            row_errors['grade_item'] = 'Archived classes cannot be edited.'
        elif item.source_type != GradeItemSourceType.MANUAL and operation != 'override':
            row_errors['grade_item'] = 'Use the linked source or the override action to change this score.'
        elif (item.schedule_id, student_id) not in enrolled:
            row_errors['student'] = 'This student is not enrolled in the selected class.'
        if not student:
            row_errors['student'] = 'Unknown student.'

        score = existing.get((item_id, student_id))
        if score and score.origin != StudentGradeItemScore.Origin.MANUAL and operation != 'override':
            row_errors['detail'] = 'Use the override actions to change this score.'
        status_value = str(change.get('status') or StudentGradeItemScore.Status.GRADED).upper()
        raw_score = None
        remarks = str(change.get('remarks') or '')
        if operation in {'upsert', 'override'}:
            if operation == 'override':
                try:
                    validate_score_reason(change.get('reason'), maximum=240)
                except serializers.ValidationError as error:
                    row_errors['reason'] = error.detail
            if status_value not in StudentGradeItemScore.Status.values:
                row_errors['status'] = 'Use GRADED or EXCUSED.'
            if len(remarks) > 160:
                row_errors['remarks'] = 'Ensure this field has no more than 160 characters.'
            if status_value == StudentGradeItemScore.Status.EXCUSED:
                try:
                    remarks = validate_score_reason(remarks)
                except serializers.ValidationError as error:
                    row_errors['remarks'] = error.detail
            elif item and status_value == StudentGradeItemScore.Status.GRADED:
                try:
                    raw_score = validate_grade_score(change.get('raw_score'), item.points_possible)
                except serializers.ValidationError as error:
                    row_errors['raw_score'] = error.detail

        if row_errors:
            errors[str(index)] = row_errors
            continue
        if 'item_revision' in change and not revision_matches(change['item_revision'], item.updated_at):
            conflicts[str(index)] = {'detail': 'The grade item changed. Review its current settings before saving.'}
            continue
        if 'score_revision' in change and not revision_matches(change['score_revision'], score.computed_at if score else None):
            already_applied = (
                (operation == 'delete' and score is None)
                or (operation == 'upsert' and score and (score.raw_score, score.status, score.remarks) == (raw_score, status_value, remarks))
            )
            if not already_applied:
                conflicts[str(index)] = {
                    'detail': 'The saved score changed.',
                    'current': str(score.raw_score) if score and score.raw_score is not None else 'Pending',
                }
                continue
        prepared.append((operation, item, student, score, raw_score, status_value, remarks, change.get('reason', '')))

    if errors:
        raise serializers.ValidationError({'changes': errors})
    if conflicts:
        raise GradeScoreConflict({'changes': conflicts})

    now = timezone.now()
    creates = []
    updates = []
    delete_ids = []
    deleted_keys = []
    affected = set()
    changed_keys = []
    history = []
    for operation, item, student, score, raw_score, status_value, remarks, reason in prepared:
        affected.add((student.id, item.grade_category_id, item.schedule_id))
        before = score_values(score)
        if operation == 'delete':
            if score:
                delete_ids.append(score.id)
                deleted_keys.append({'grade_item': item.id, 'student': student.id})
                history.append(score_change(user, item, student.id, 'CLEAR', before, {}))
            continue
        changed_keys.append((item.id, student.id))
        if score:
            score.raw_score = raw_score
            score.status = status_value
            score.remarks = remarks
            score.computed_at = now
            if operation == 'override':
                score.origin = StudentGradeItemScore.Origin.OVERRIDE
                score.override_reason = reason
            updates.append(score)
        else:
            score = StudentGradeItemScore(
                grade_item=item,
                student=student,
                raw_score=raw_score,
                status=status_value,
                remarks=remarks,
                origin=StudentGradeItemScore.Origin.OVERRIDE if operation == 'override' else StudentGradeItemScore.Origin.MANUAL,
                override_reason=reason if operation == 'override' else '',
            )
            creates.append(score)
        after = score_values(score)
        if before != after:
            history.append(score_change(user, item, student.id, 'OVERRIDE' if operation == 'override' else 'MARK', before, after))

    if delete_ids:
        StudentGradeItemScore.objects.filter(id__in=delete_ids).delete()
    if creates:
        StudentGradeItemScore.objects.bulk_create(creates, batch_size=500)
    if updates:
        StudentGradeItemScore.objects.bulk_update(
            updates, ('raw_score', 'status', 'remarks', 'computed_at', 'origin', 'override_reason'), batch_size=500,
        )
    GradeChange.objects.bulk_create(history, batch_size=500)

    recompute_student_categories_bulk(affected)
    changed_key_set = set(changed_keys)
    updated = [
        score
        for score in StudentGradeItemScore.objects.filter(
            grade_item_id__in={key[0] for key in changed_keys},
            student_id__in={key[1] for key in changed_keys},
        ).select_related(
            'grade_item', 'grade_item__grade_category', 'grade_item__grade_category__subject',
            'grade_item__schedule', 'student',
        )
        if (score.grade_item_id, score.student_id) in changed_key_set
    ] if changed_keys else []
    return {'updated': updated, 'deleted': deleted_keys}
